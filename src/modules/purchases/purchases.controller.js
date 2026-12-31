const { ObjectId } = require('mongodb');
const { getClient, getCollections } = require('../../config/db');
const { generateVariantId, generatePaymentId, generateVoucherNo } = require('../../utils/idGenerators');
const { normalizePaidBy } = require('../supplierPayments/supplierPayments.controller');
const {
    calcPurchaseExtraPool,
    allocateExtraAcrossVariants,
    reconcileBatchExtraOnPurchaseEdit
} = require('../../utils/batchCost');
const {
    resolveDhakaBusinessDate,
    buildDhakaDateRange
} = require('../../utils/dateRange');
const { formatDhakaDateStr } = require('../returns/returns.controller');

const roundMoney = (v) => Math.round((Number(v) || 0) * 100) / 100;

const ALLOWED_PURCHASE_PAYMENT_METHODS = [
    "Cash",
    "Bank Transfer",
    "bKash",
    "Nagad",
    "Rocket",
    "Cheque",
    "Card",
    "Others"
];

const getPurchases = async (req, res) => {
    const { purchaseCollection } = getCollections();

    try {
        const {
            search,
            startDate,
            endDate,
            supplierId,
            condition,
            hasImei,
            paymentStatus,
            purchaseType,
            minAmount,
            maxAmount,
            page,
            limit,
            sortBy,
            sortOrder,
            raw
        } = req.query;

        // Support raw array query if requested
        if (raw === "true") {
            const rawPurchases = await purchaseCollection.find().sort({ createdAt: -1 }).toArray();
            return res.send(rawPurchases);
        }

        const andConditions = [];

        // 1. Date range filter on purchaseDate (Asia/Dhaka half-open BSON Date range)
        if (startDate || endDate) {
            const dateRange = buildDhakaDateRange(startDate, endDate);
            if (dateRange) {
                andConditions.push({ purchaseDate: dateRange });
            }
        }

        // 2. Global search filter across invoice #, exchange #, variantId, paymentId, supplier, phone, barcode, IMEIs
        if (search && search.trim()) {
            const clean = search.trim();
            const regex = new RegExp(clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
            andConditions.push({
                $or: [
                    { invoiceNo: regex },
                    { exchangeNo: regex },
                    { productName: regex },
                    { supplier: regex },
                    { supplierName: regex },
                    { "supplier.name": regex },
                    { "supplier.phone": regex },
                    { condition: regex },
                    { paymentMethod: regex },
                    { "variants.variantId": regex },
                    { "variants.title": regex },
                    { "variants.barcode": regex },
                    { "variants.imeis.imei1": regex },
                    { "variants.imeis.imei2": regex },
                    { "variants.imeis": regex },
                    { "payments.paymentId": regex }
                ]
            });
        }

        // 3. Supplier filter (by supplierId, nested supplierId, or supplierName)
        if (supplierId && supplierId !== 'all') {
            const orSupplier = [
                { supplierId: supplierId },
                { "supplier.supplierId": supplierId }
            ];
            if (ObjectId.isValid(supplierId)) {
                orSupplier.push({ supplierId: new ObjectId(supplierId) });
                orSupplier.push({ "supplier.supplierId": new ObjectId(supplierId) });
            }
            const cleanSup = supplierId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            orSupplier.push({ supplierName: new RegExp(`^${cleanSup}$`, 'i') });
            orSupplier.push({ "supplier.name": new RegExp(`^${cleanSup}$`, 'i') });
            orSupplier.push({ supplier: new RegExp(`^${cleanSup}$`, 'i') });
            andConditions.push({ $or: orSupplier });
        }

        // 4. Condition filter (new, refurbished, used)
        if (condition && condition !== 'all') {
            andConditions.push({ condition: condition.toLowerCase() });
        }

        // 5. Payment status filter (paid, partial, due)
        if (paymentStatus && paymentStatus !== 'all') {
            andConditions.push({ paymentStatus: paymentStatus.toLowerCase() });
        }

        // 6. Purchase type filter (wholesale vs exchange)
        if (purchaseType && purchaseType !== 'all') {
            andConditions.push({
                $or: [
                    { purchaseType: purchaseType.toLowerCase() },
                    ...(purchaseType === 'exchange' ? [{ isExchange: true }] : [])
                ]
            });
        }

        // 7. Has IMEI tracking filter
        if (hasImei && hasImei !== 'all') {
            if (hasImei === 'true' || hasImei === true) {
                andConditions.push({ hasImei: true });
            } else {
                andConditions.push({
                    $or: [{ hasImei: false }, { hasImei: { $exists: false } }]
                });
            }
        }

        // 8. Total cost amount range filter
        if (minAmount !== undefined && minAmount !== '' && !isNaN(Number(minAmount))) {
            andConditions.push({ totalCost: { $gte: Number(minAmount) } });
        }
        if (maxAmount !== undefined && maxAmount !== '' && !isNaN(Number(maxAmount))) {
            andConditions.push({ totalCost: { $lte: Number(maxAmount) } });
        }

        // Pagination & Sorting setup
        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.max(1, Math.min(200, parseInt(limit, 10) || 10));
        const skipNum = (pageNum - 1) * limitNum;

        const allowedSortFields = [
            'createdAt',
            'purchaseDate',
            'totalCost',
            'paidAmount',
            'dueAmount',
            'totalQuantity',
            'productName',
            'supplierName',
            'invoiceNo'
        ];
        const sortField = allowedSortFields.includes(sortBy) ? sortBy : 'createdAt';
        const sortDirection = sortOrder === 'asc' ? 1 : -1;

        // Robust fallback enrichment for any older legacy documents
        const enrichmentStages = [
            {
                $addFields: {
                    totalQuantity: {
                        $ifNull: [
                            "$totalQuantity",
                            {
                                $reduce: {
                                    input: { $ifNull: ["$variants", []] },
                                    initialValue: 0,
                                    in: { $add: ["$$value", { $toDouble: { $ifNull: ["$$this.quantity", 0] } }] }
                                }
                            }
                        ]
                    },
                    subtotal: {
                        $ifNull: [
                            "$subtotal",
                            {
                                $reduce: {
                                    input: { $ifNull: ["$variants", []] },
                                    initialValue: 0,
                                    in: {
                                        $add: [
                                            "$$value",
                                            {
                                                $multiply: [
                                                    { $toDouble: { $ifNull: ["$$this.quantity", 0] } },
                                                    { $toDouble: { $ifNull: ["$$this.purchasePrice", 0] } }
                                                ]
                                            }
                                        ]
                                    }
                                }
                            }
                        ]
                    },
                    shippingCost: { $toDouble: { $ifNull: ["$shippingCost", 0] } },
                    extraCost: { $toDouble: { $ifNull: ["$extraCost", 0] } }
                }
            },
            {
                $addFields: {
                    totalCost: {
                        $ifNull: [
                            "$totalCost",
                            { $add: ["$subtotal", "$shippingCost", "$extraCost"] }
                        ]
                    },
                    paidAmount: { $ifNull: ["$paidAmount", "$totalCost"] },
                    dueAmount: { $ifNull: ["$dueAmount", 0] },
                    paymentStatus: { $ifNull: ["$paymentStatus", "paid"] },
                    supplierName: {
                        $ifNull: [
                            "$supplierName",
                            {
                                $cond: [
                                    { $eq: [{ $type: "$supplier" }, "string"] },
                                    "$supplier",
                                    { $ifNull: ["$supplier.name", "Wholesale Vendor"] }
                                ]
                            }
                        ]
                    },
                    totalVariants: { $size: { $ifNull: ["$variants", []] } }
                }
            }
        ];

        const matchStage = andConditions.length > 0 ? [{ $match: { $and: andConditions } }] : [];

        const statsGroupStage = {
            $group: {
                _id: null,
                totalPurchases: { $sum: 1 },
                totalInvestment: { $sum: { $ifNull: ["$totalCost", 0] } },
                totalPaid: { $sum: { $ifNull: ["$paidAmount", 0] } },
                totalDue: { $sum: { $ifNull: ["$dueAmount", 0] } },
                totalQuantity: { $sum: { $ifNull: ["$totalQuantity", 0] } },
                totalSubtotal: { $sum: { $ifNull: ["$subtotal", 0] } },
                totalShipping: { $sum: { $ifNull: ["$shippingCost", 0] } },
                totalExtra: { $sum: { $ifNull: ["$extraCost", 0] } },
                avgPurchaseCost: { $avg: { $ifNull: ["$totalCost", 0] } },
                uniqueSuppliers: { $addToSet: "$supplierName" },
                uniqueProducts: { $addToSet: "$productName" }
            }
        };

        const statsProjectStage = {
            $project: {
                _id: 0,
                totalPurchases: 1,
                totalInvestment: { $round: ["$totalInvestment", 2] },
                totalPaid: { $round: ["$totalPaid", 2] },
                totalDue: { $round: ["$totalDue", 2] },
                totalQuantity: 1,
                totalSubtotal: { $round: ["$totalSubtotal", 2] },
                totalShipping: { $round: ["$totalShipping", 2] },
                totalExtra: { $round: ["$totalExtra", 2] },
                avgPurchaseCost: { $round: ["$avgPurchaseCost", 2] },
                uniqueSuppliersCount: { $size: "$uniqueSuppliers" },
                uniqueProductsCount: { $size: "$uniqueProducts" }
            }
        };

        // Aggregation pipeline with $facet
        const pipeline = [
            ...enrichmentStages,
            ...matchStage,
            {
                $facet: {
                    summary: [statsGroupStage, statsProjectStage],
                    purchases: [
                        { $sort: { [sortField]: sortDirection } },
                        { $skip: skipNum },
                        { $limit: limitNum },
                        {
                            $lookup: {
                                from: "products",
                                let: { pId: "$productId" },
                                pipeline: [
                                    {
                                        $match: {
                                            $expr: {
                                                $or: [
                                                    { $eq: ["$_id", "$$pId"] },
                                                    { $eq: [{ $toString: "$_id" }, { $toString: "$$pId" }] }
                                                ]
                                            }
                                        }
                                    },
                                    {
                                        $project: {
                                            _id: 1,
                                            name: 1,
                                            brand: 1,
                                            category: 1,
                                            thumbnail: {
                                                $ifNull: [
                                                    { $arrayElemAt: ["$images.url", 0] },
                                                    { $arrayElemAt: ["$images", 0] },
                                                    "$image"
                                                ]
                                            }
                                        }
                                    }
                                ],
                                as: "productInfo"
                            }
                        },
                        {
                            $addFields: {
                                productThumbnail: { $arrayElemAt: ["$productInfo.thumbnail", 0] },
                                productBrand: { $arrayElemAt: ["$productInfo.brand", 0] }
                            }
                        },
                        {
                            $project: { productInfo: 0 }
                        }
                    ]
                }
            }
        ];

        // Overall lifetime summary (unfiltered stats)
        const overallPipeline = [
            ...enrichmentStages,
            statsGroupStage,
            statsProjectStage
        ];

        const [facetResult, overallResult] = await Promise.all([
            purchaseCollection.aggregate(pipeline).toArray(),
            purchaseCollection.aggregate(overallPipeline).toArray()
        ]);

        const facetData = facetResult[0] || { summary: [], purchases: [] };
        const defaultSummary = {
            totalPurchases: 0,
            totalInvestment: 0,
            totalPaid: 0,
            totalDue: 0,
            totalQuantity: 0,
            totalSubtotal: 0,
            totalShipping: 0,
            totalExtra: 0,
            avgPurchaseCost: 0,
            uniqueSuppliersCount: 0,
            uniqueProductsCount: 0
        };

        const filteredStats = facetData.summary[0] || defaultSummary;
        const overallStats = overallResult[0] || defaultSummary;

        const totalCount = filteredStats.totalPurchases;
        const totalPages = Math.ceil(totalCount / limitNum) || 1;

        res.send({
            purchases: facetData.purchases,
            filteredStats,
            overallStats,
            pagination: {
                totalCount,
                totalPages,
                currentPage: pageNum,
                limit: limitNum,
                hasNextPage: pageNum < totalPages,
                hasPrevPage: pageNum > 1
            }
        });
    } catch (err) {
        console.error("Error fetching purchases:", err);
        res.status(500).send({ message: "Failed to fetch purchases", error: err.message });
    }
};

const getPurchaseById = async (req, res) => {
    const { purchaseCollection } = getCollections();

    try {
        const { id } = req.params;
        const orQuery = [{ invoiceNo: id }];
        if (ObjectId.isValid(id)) {
            orQuery.push({ _id: new ObjectId(id) });
        }

        const pipeline = [
            { $match: { $or: orQuery } },
            {
                $lookup: {
                    from: "suppliers",
                    let: { sId: "$supplierId" },
                    pipeline: [
                        {
                            $match: {
                                $expr: {
                                    $or: [
                                        { $eq: ["$_id", "$$sId"] },
                                        { $eq: [{ $toString: "$_id" }, { $toString: "$$sId" }] }
                                    ]
                                }
                            }
                        }
                    ],
                    as: "supplierDetails"
                }
            },
            {
                $lookup: {
                    from: "products",
                    let: { pId: "$productId" },
                    pipeline: [
                        {
                            $match: {
                                $expr: {
                                    $or: [
                                        { $eq: ["$_id", "$$pId"] },
                                        { $eq: [{ $toString: "$_id" }, { $toString: "$$pId" }] }
                                    ]
                                }
                            }
                        }
                    ],
                    as: "productDetails"
                }
            },
            {
                $lookup: {
                    from: "returns",
                    let: { purId: "$_id", purIdStr: { $toString: "$_id" } },
                    pipeline: [
                        {
                            $match: {
                                sourceType: "purchase_warranty",
                                $expr: {
                                    $or: [
                                        { $eq: ["$purchaseId", "$$purId"] },
                                        { $eq: ["$purchaseIdStr", "$$purIdStr"] }
                                    ]
                                }
                            }
                        },
                        { $sort: { createdAt: -1 } }
                    ],
                    as: "warrantyClaims"
                }
            },
            {
                $addFields: {
                    supplierInfo: { $arrayElemAt: ["$supplierDetails", 0] },
                    productInfo: { $arrayElemAt: ["$productDetails", 0] },
                    supplierName: { $ifNull: ["$supplierName", "$supplier"] }
                }
            },
            {
                $project: {
                    supplierDetails: 0,
                    productDetails: 0
                }
            }
        ];

        const results = await purchaseCollection.aggregate(pipeline).toArray();
        if (!results || results.length === 0) {
            return res.status(404).send({ message: "Purchase record not found" });
        }

        res.send(results[0]);
    } catch (err) {
        console.error("Error fetching purchase details:", err);
        res.status(500).send({ message: "Failed to fetch purchase details" });
    }
};

const deletePurchase = async (req, res) => {
    const { purchaseCollection } = getCollections();

    try {
        const { id } = req.params;
        if (!ObjectId.isValid(id)) {
            return res.status(400).send({ message: "Invalid purchase ID format" });
        }
        const result = await purchaseCollection.deleteOne({ _id: new ObjectId(id) });
        if (result.deletedCount === 0) {
            return res.status(404).send({ message: "Purchase record not found" });
        }
        res.send({ success: true, message: "Purchase record deleted successfully" });
    } catch (err) {
        console.error("Error deleting purchase:", err);
        res.status(500).send({ message: "Failed to delete purchase record" });
    }
};

const createPurchase = async (req, res) => {
    const {
        productCollection,
        purchaseCollection,
        supplierPaymentCollection,
        returnCollection,
        salesCollection
    } = getCollections();

    try {
        const data = req.body;
        const paidBy = normalizePaidBy(data?.paidBy);
        if (data && 'paidBy' in data) {
            delete data.paidBy;
        }
        const now = new Date();
        data.createdAt = now;
        data.updatedAt = now;
        const purchaseDateObj = resolveDhakaBusinessDate(data.purchaseDate, now);
        data.purchaseDate = purchaseDateObj;

        // 1. Origin & Exchange Traceability
        const purchaseType = data.purchaseType || (data.isExchange ? "exchange" : "wholesale");
        data.purchaseType = purchaseType;
        data.isExchange = Boolean(data.isExchange || purchaseType === "exchange");
        data.exchangeId = data.exchangeId && ObjectId.isValid(data.exchangeId) ? new ObjectId(data.exchangeId) : null;
        data.exchangeNo = data.exchangeNo || null;

        // 2. Normalize Nested Supplier Object
        const rawSup = data.supplier && typeof data.supplier === "object" ? data.supplier : {};
        const supId = rawSup.supplierId || data.supplierId;
        const supplierId = supId && ObjectId.isValid(supId) ? new ObjectId(supId) : null;
        const supplierType = rawSup.type || (purchaseType === "exchange" ? "customer" : "vendor");
        const supplierName = String(
            rawSup.name ||
            data.supplierName ||
            (typeof data.supplier === "string" ? data.supplier : "") ||
            (supplierType === "customer" ? "Walk-In Customer" : "Wholesale Vendor")
        ).trim();
        const supplierPhone = (rawSup.phone || data.supplierPhone || "").trim();
        const supplierNid = (rawSup.nid || data.supplierNid || "").trim();
        const supplierAddress = (rawSup.address || data.supplierAddress || "").trim();

        data.supplier = {
            supplierId,
            type: supplierType,
            name: supplierName,
            phone: supplierPhone,
            nid: supplierNid,
            address: supplierAddress
        };
        data.supplierId = supplierId;
        data.supplierName = supplierName; // Backward compatibility mirror

        // 3. Normalize IMEIs across purchased variants
        if (Array.isArray(data.variants)) {
            data.variants = data.variants.map(v => ({
                ...v,
                returnedQuantity: Number(v.returnedQuantity) || 0,
                returnedImeis: Array.isArray(v.returnedImeis) ? v.returnedImeis : [],
                imeis: (Array.isArray(v.imeis) ? v.imeis : []).map(item => {
                    if (typeof item === 'string') {
                        const trimmed = item.trim();
                        return trimmed ? { imei1: trimmed, imei2: "" } : null;
                    }
                    if (item && typeof item === 'object') {
                        const im1 = (item.imei1 || item.imei || "").trim();
                        const im2 = (item.imei2 || "").trim();
                        return im1 ? { imei1: im1, imei2: im2 } : null;
                    }
                    return null;
                }).filter(Boolean)
            }));
        }

        // 4. Precompute summary metrics and ensure collision-free variantIds
        const assignedPurchaseIds = new Set();
        const purchasedVariants = await Promise.all(
            (Array.isArray(data.variants) ? data.variants : []).map(async (v) => {
                const variantId = v.variantId || await generateVariantId(assignedPurchaseIds);
                assignedPurchaseIds.add(variantId);
                return {
                    ...v,
                    variantId,
                    returnedQuantity: Number(v.returnedQuantity) || 0,
                    returnedImeis: Array.isArray(v.returnedImeis) ? v.returnedImeis : []
                };
            })
        );
        data.variants = purchasedVariants;

        // 4b. Step 3 Replacement Take-Back Integration (consumes strictly `sent_to_supplier` records FIFO)
        const anyTakeBackRequested = purchasedVariants.some(
            (v) => v.takeBackReplacement === true && (Number(v.quantity) || 0) > 0
        );
        const consumedReturnEntries = []; // { returnDoc, takeQty, prevUnitCost, shareSendingCost, newUnitPrice, repImeisSlice }

        if (anyTakeBackRequested && data.productId && ObjectId.isValid(data.productId) && !data.isExchange) {
            const prodIdStr = String(data.productId);
            const sentAndConds = [
                { status: 'sent_to_supplier' },
                {
                    $or: [
                        { productIdStr: prodIdStr },
                        { productId: new ObjectId(prodIdStr) }
                    ]
                }
            ];

            const supOr = [];
            if (supplierId) {
                supOr.push({ supplierId }, { supplierIdStr: supplierId.toString() });
            }
            if (supplierName) {
                const escapedSup = supplierName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                supOr.push({ supplierName: new RegExp(`^${escapedSup}$`, 'i') });
            }
            if (supOr.length > 0) {
                sentAndConds.push({ $or: supOr });
            }

            const sentReturnDocs = await returnCollection
                .find({ $and: sentAndConds })
                .sort({ 'supplierDispatch.sentAt': 1, createdAt: 1 })
                .toArray();

            const workingPool = sentReturnDocs.map((doc) => ({
                doc,
                remPendingQty: Math.max(1, Number(doc.pendingQuantity ?? doc.quantity) || 1),
                remSendingCost: Math.round(Math.max(0, Number(doc.remainingSendingCost ?? doc.sendingCost) || 0)),
                prevUnitCost: Number(doc.unitPurchasePrice || doc.unitCostPrice) || 0
            }));

            const isSimpleIncoming = data.productType === 'simple' || purchasedVariants.length === 1;

            for (let vIdx = 0; vIdx < purchasedVariants.length; vIdx++) {
                const v = purchasedVariants[vIdx];
                if (v.takeBackReplacement !== true) continue;
                const vQty = Math.max(0, Number(v.quantity) || 0);
                if (vQty <= 0) continue;

                const vVarId = String(v.variantId || '').trim();
                const vBar = String(v.barcode || '').trim().toLowerCase();
                const vTitle = String(v.title || '').trim().toLowerCase();

                const matchingPool = workingPool.filter((entry) => {
                    if (entry.remPendingQty <= 0) return false;
                    const r = entry.doc;
                    if (vVarId && r.variantId && String(r.variantId).trim() === vVarId) return true;
                    if (vBar && r.barcode && String(r.barcode).trim().toLowerCase() === vBar) return true;
                    if (vTitle && r.variantTitle && String(r.variantTitle).trim().toLowerCase() === vTitle) return true;
                    if (isSimpleIncoming && (vTitle === 'standard' || vTitle === 'standard item' || !vTitle)) return true;
                    return false;
                });

                const requestedCap = v.requestedReplacementQty !== undefined && v.requestedReplacementQty !== null
                    ? Math.max(0, Math.min(vQty, Number(v.requestedReplacementQty) || 0))
                    : vQty;

                let need = requestedCap;
                let repQty = 0;
                let alreadyPaidCredit = 0;
                let returnSendingExtraCost = 0;
                const variantConsumed = [];
                const settledNos = [];

                for (const entry of matchingPool) {
                    if (need <= 0) break;
                    if (entry.remPendingQty <= 0) continue;
                    const takeQty = Math.min(need, entry.remPendingQty);
                    const shareSending = takeQty >= entry.remPendingQty
                        ? entry.remSendingCost
                        : Math.round((entry.remSendingCost * takeQty) / entry.remPendingQty);

                    entry.remPendingQty -= takeQty;
                    entry.remSendingCost = Math.max(0, entry.remSendingCost - shareSending);
                    need -= takeQty;

                    repQty += takeQty;
                    alreadyPaidCredit = roundMoney(alreadyPaidCredit + takeQty * entry.prevUnitCost);
                    returnSendingExtraCost += shareSending;
                    if (entry.doc.returnNo) settledNos.push(entry.doc.returnNo);

                    variantConsumed.push({
                        returnDoc: entry.doc,
                        takeQty,
                        prevUnitCost: entry.prevUnitCost,
                        shareSendingCost: shareSending
                    });
                }

                if (repQty > 0) {
                    const isUnlocked = Boolean(v.isPriceUnlocked);
                    if (!isUnlocked && alreadyPaidCredit > 0) {
                        v.purchasePrice = roundMoney(alreadyPaidCredit / repQty);
                    }
                    const effectiveUnitPrice = Number(v.purchasePrice) || 0;
                    const newBuyQty = Math.max(0, vQty - repQty);
                    const repPriceDiff = roundMoney(repQty * effectiveUnitPrice - alreadyPaidCredit);

                    v.replacementQty = repQty;
                    v.newPurchaseQty = newBuyQty;
                    v.alreadyPaidCredit = alreadyPaidCredit;
                    v.isPriceUnlocked = isUnlocked;
                    v.priceDiffAmount = repPriceDiff;
                    v.returnSendingExtraCost = returnSendingExtraCost;
                    v.settledReturnNos = settledNos;

                    // Slice replacement IMEIs sequentially across consumed return docs
                    const vImeis = Array.isArray(v.imeis) ? v.imeis : [];
                    let imeiCursor = 0;
                    for (const vc of variantConsumed) {
                        const slice = vImeis.slice(imeiCursor, imeiCursor + vc.takeQty);
                        imeiCursor += slice.length;
                        consumedReturnEntries.push({
                            ...vc,
                            newUnitPrice: effectiveUnitPrice,
                            repImeisSlice: slice
                        });
                    }
                }
            }
        }

        let totalQty = 0;
        let grossGoodsValue = 0;
        let totalReplacementCredit = 0;
        let totalReplacementUnits = 0;
        let totalReplacementPriceDiff = 0;
        let totalReplacementSendingExtra = 0;
        const allSettledReturnNos = [];
        let totalImeis = 0;

        for (const v of purchasedVariants) {
            const q = Number(v.quantity) || 0;
            const p = Number(v.purchasePrice) || 0;
            totalQty += q;
            grossGoodsValue = roundMoney(grossGoodsValue + q * p);
            if ((Number(v.replacementQty) || 0) > 0) {
                totalReplacementUnits += Number(v.replacementQty) || 0;
                totalReplacementCredit = roundMoney(totalReplacementCredit + (Number(v.alreadyPaidCredit) || 0));
                totalReplacementPriceDiff = roundMoney(totalReplacementPriceDiff + (Number(v.priceDiffAmount) || 0));
                totalReplacementSendingExtra += Math.round(Math.max(0, Number(v.returnSendingExtraCost) || 0));
                if (Array.isArray(v.settledReturnNos)) {
                    allSettledReturnNos.push(...v.settledReturnNos);
                }
            }
            if (Array.isArray(v.imeis)) {
                totalImeis += v.imeis.length;
            }
        }

        const hasSupplierReplacement = totalReplacementUnits > 0;
        const shippingCost = Number(data.shippingCost) || 0;
        const extraCost = Number(data.extraCost) || 0;
        const includeShippingInTotal = data.includeShippingInTotal === true;
        const includeExtraInTotal = data.includeExtraInTotal === true;

        let subtotal = grossGoodsValue;
        let totalCost;
        let leftoverSupplierCredit = 0;

        if (hasSupplierReplacement) {
            const rawSubtotalPayable = roundMoney(grossGoodsValue - totalReplacementCredit);
            const rawTotalCost = roundMoney(
                rawSubtotalPayable +
                (includeShippingInTotal ? shippingCost : 0) +
                (includeExtraInTotal ? extraCost : 0)
            );
            if (rawTotalCost >= 0) {
                subtotal = roundMoney(Math.max(0, rawSubtotalPayable));
                totalCost = rawTotalCost;
            } else {
                subtotal = 0;
                totalCost = 0;
                leftoverSupplierCredit = roundMoney(Math.abs(rawTotalCost));
            }
            data.hasSupplierReplacement = true;
            data.grossGoodsValue = grossGoodsValue;
            data.replacementUnitsCount = totalReplacementUnits;
            data.replacementCreditApplied = totalReplacementCredit;
            data.replacementPriceDiff = totalReplacementPriceDiff;
            data.replacementSendingExtraCost = totalReplacementSendingExtra;
            data.settledReturnNos = [...new Set(allSettledReturnNos)];
            data.leftoverSupplierCredit = leftoverSupplierCredit;
        } else {
            totalCost = data.totalCost !== undefined && data.totalCost !== ''
                ? Number(data.totalCost)
                : subtotal + (includeShippingInTotal ? shippingCost : 0) + (includeExtraInTotal ? extraCost : 0);
        }

        const totalExtraPool = calcPurchaseExtraPool({
            isExchange: data.isExchange,
            purchaseType,
            shippingCost,
            extraCost
        });
        const variantExtraShares = allocateExtraAcrossVariants(purchasedVariants, totalExtraPool);
        for (let idx = 0; idx < purchasedVariants.length; idx++) {
            purchasedVariants[idx].batchId = purchasedVariants[idx].batchId || new ObjectId().toString();
            purchasedVariants[idx].allocatedExtraCost = variantExtraShares[idx] || 0;
        }
        data.variants = purchasedVariants;

        data.totalQuantity = totalQty;
        data.subtotal = subtotal;
        data.shippingCost = shippingCost;
        data.extraCost = extraCost;
        data.includeShippingInTotal = includeShippingInTotal;
        data.includeExtraInTotal = includeExtraInTotal;
        data.totalCost = totalCost;
        data.totalVariants = purchasedVariants.length;
        data.totalImeis = totalImeis;

        // 5. Payment, Due, and Multi-Installment Tracking
        const rawPaidAmount = data.paidAmount !== undefined && data.paidAmount !== ''
            ? Math.max(0, Number(data.paidAmount))
            : totalCost;
        const paidAmount = hasSupplierReplacement && totalCost === 0
            ? 0
            : Math.min(totalCost, rawPaidAmount);
        const dueAmount = Math.round(Math.max(0, totalCost - paidAmount) * 100) / 100;
        const paymentStatus = dueAmount <= 0 ? "paid" : (paidAmount > 0 ? "partial" : "due");
        const paymentMethod = data.paymentMethod || (purchaseType === "exchange" ? "Exchange" : "Cash");

        const localPaymentIds = new Set();
        const rawPayments = Array.isArray(data.payments) && data.payments.length > 0
            ? data.payments
            : (paidAmount > 0 ? [
                {
                    amount: paidAmount,
                    method: paymentMethod,
                    date: purchaseDateObj,
                    note: data.paymentNote || (purchaseType === "exchange" ? "Exchange value credited" : "Initial payment")
                }
            ] : []);

        const isWholesaleInitialVoucher = !data.isExchange && purchaseType !== "exchange" && paidAmount > 0;
        const initialVoucherNo = isWholesaleInitialVoucher ? await generateVoucherNo() : null;

        const payments = await Promise.all(
            rawPayments.map(async (p) => {
                const paymentId = p.paymentId || await generatePaymentId(localPaymentIds);
                localPaymentIds.add(paymentId);
                return {
                    paymentId,
                    ...(initialVoucherNo ? { voucherNo: initialVoucherNo, type: "initial_purchase_payment", remainingDue: dueAmount } : {}),
                    amount: Number(p.amount) || 0,
                    method: p.method || paymentMethod,
                    date: p.date ? resolveDhakaBusinessDate(p.date, purchaseDateObj) : purchaseDateObj,
                    note: p.note || data.paymentNote || ""
                };
            })
        );

        data.paidAmount = paidAmount;
        data.dueAmount = dueAmount;
        data.paymentStatus = paymentStatus;
        data.paymentMethod = paymentMethod;
        data.payments = payments;

        // 6. Return Lifecycle Defaults
        data.returnStatus = data.returnStatus || "none";
        data.refundAmount = Number(data.refundAmount) || 0;
        data.returns = Array.isArray(data.returns) ? data.returns : [];

        // Compute prior supplier due before inserting this purchase (for voucher audit)
        let prevSupplierDue = 0;
        if (isWholesaleInitialVoucher && (supplierId || supplierName)) {
            const supOr = [];
            if (supplierId) {
                supOr.push({ supplierId }, { supplierId: supplierId.toString() }, { "supplier.supplierId": supplierId }, { "supplier.supplierId": supplierId.toString() });
            }
            if (supplierName) {
                const escapedSup = supplierName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                const supRegex = new RegExp(`^${escapedSup}$`, 'i');
                supOr.push({ supplierName: supRegex }, { supplier: supRegex }, { "supplier.name": supRegex });
            }
            const priorPurchases = await purchaseCollection
                .find(
                    {
                        $and: [
                            { $or: supOr },
                            { isExchange: { $ne: true } },
                            { purchaseType: { $ne: "exchange" } }
                        ]
                    },
                    { projection: { totalCost: 1, paidAmount: 1, dueAmount: 1, refundAmount: 1, cashRefunded: 1 } }
                )
                .toArray();
            for (const pp of priorPurchases) {
                const pCost = roundMoney(Math.max(0, Number(pp.totalCost) || 0));
                const pPaid = roundMoney(Math.max(0, Number(pp.paidAmount) || 0));
                const pRef = roundMoney(Math.max(0, Number(pp.refundAmount) || 0));
                const pCashRef = roundMoney(Math.max(0, Number(pp.cashRefunded) || 0));
                const pComputed = roundMoney(Math.max(0, Math.max(0, pCost - pRef) - Math.max(0, pPaid - pCashRef)));
                const pDue = pp.dueAmount !== undefined && pp.dueAmount !== null
                    ? roundMoney(Math.max(0, Number(pp.dueAmount) || 0))
                    : pComputed;
                prevSupplierDue = roundMoney(prevSupplierDue + pDue);
            }
        }

        // ⚡ SPEED OPTIMIZATION 1: PARALLEL EXECUTION & SPEED OPTIMIZATION 2: LIGHTWEIGHT PROJECTION
        // Runs insertOne AND findOne at the exact same moment; only fetches lightweight fields!
        const productId = data.productId;
        const productQuery = (productId && ObjectId.isValid(productId) && purchasedVariants.length > 0)
            ? { _id: new ObjectId(productId) }
            : null;

        const [result, product] = await Promise.all([
            purchaseCollection.insertOne(data),
            productQuery ? productCollection.findOne(productQuery, {
                projection: { variants: 1, productType: 1, hasImei: 1, warranty: 1 }
            }) : null
        ]);

        // 7. Merge purchased variants and batches into productCollection
        if (product && productQuery) {
            const existingVariants = Array.isArray(product.variants) ? product.variants : [];
            const updatedVariants = [...existingVariants];
            const isSimple = product.productType === "simple" || data.productType === "simple";
            const purchaseWarranty = Math.max(0, Math.round(Number(data.warranty) || 0));
            const existingProductWarranty = Math.max(0, Math.round(Number(product.warranty) || 0));
            const replacementBatchWarranty = purchaseWarranty > 0 ? purchaseWarranty : existingProductWarranty;

            for (const incoming of purchasedVariants) {
                const incomingTitle = (incoming.title || "").trim().toLowerCase();
                const incomingBarcode = (incoming.barcode || "").trim().toLowerCase();
                const incomingQty = Number(incoming.quantity) || 0;
                const incomingPrice = Number(incoming.purchasePrice) || 0;
                const incomingImeis = Array.isArray(incoming.imeis) ? incoming.imeis : [];

                const incomingAllocatedExtra = Math.round(Math.max(0, Number(incoming.allocatedExtraCost) || 0));
                const repQty = Math.max(0, Math.min(incomingQty, Number(incoming.replacementQty) || 0));
                const newBuyQty = Math.max(0, incomingQty - repQty);
                const returnSendingExtraCost = Math.round(Math.max(0, Number(incoming.returnSendingExtraCost) || 0));

                const incomingBatches = [];
                if (repQty > 0 && newBuyQty > 0) {
                    const repPurchaseExtra = Math.round((incomingAllocatedExtra * repQty) / incomingQty);
                    const newPurchaseExtra = Math.max(0, incomingAllocatedExtra - repPurchaseExtra);
                    const repTotalExtra = repPurchaseExtra + returnSendingExtraCost;

                    incomingBatches.push({
                        batchId: `${incoming.batchId || new ObjectId().toString()}-REP`,
                        invoiceNo: data.invoiceNo || (incoming.settledReturnNos?.[0] ? `${incoming.settledReturnNos[0]} (REPLACE)` : 'SUP-REPLACE'),
                        supplierId: supplierId || null,
                        supplierName: supplierName,
                        supplierType: 'supplier_replacement',
                        purchasePrice: incomingPrice,
                        allocatedExtraCost: repTotalExtra,
                        remainingExtraCost: repTotalExtra,
                        returnSendingExtraCost,
                        warranty: replacementBatchWarranty,
                        receivedQuantity: repQty,
                        remainingQuantity: repQty,
                        imeis: incomingImeis.slice(0, repQty),
                        purchaseDate: purchaseDateObj,
                        createdAt: now
                    });

                    incomingBatches.push({
                        batchId: incoming.batchId || new ObjectId().toString(),
                        invoiceNo: data.invoiceNo || (purchaseType === "exchange" ? data.exchangeNo : "") || "",
                        supplierId: supplierId || null,
                        supplierName: supplierName,
                        supplierType: supplierType,
                        purchasePrice: incomingPrice,
                        allocatedExtraCost: newPurchaseExtra,
                        remainingExtraCost: newPurchaseExtra,
                        warranty: purchaseWarranty,
                        receivedQuantity: newBuyQty,
                        remainingQuantity: newBuyQty,
                        imeis: incomingImeis.slice(repQty),
                        purchaseDate: purchaseDateObj,
                        createdAt: now
                    });
                } else if (repQty > 0) {
                    const repTotalExtra = incomingAllocatedExtra + returnSendingExtraCost;
                    incomingBatches.push({
                        batchId: incoming.batchId || new ObjectId().toString(),
                        invoiceNo: data.invoiceNo || (incoming.settledReturnNos?.[0] ? `${incoming.settledReturnNos[0]} (REPLACE)` : 'SUP-REPLACE'),
                        supplierId: supplierId || null,
                        supplierName: supplierName,
                        supplierType: 'supplier_replacement',
                        purchasePrice: incomingPrice,
                        allocatedExtraCost: repTotalExtra,
                        remainingExtraCost: repTotalExtra,
                        returnSendingExtraCost,
                        warranty: replacementBatchWarranty,
                        receivedQuantity: incomingQty,
                        remainingQuantity: incomingQty,
                        imeis: incomingImeis,
                        purchaseDate: purchaseDateObj,
                        createdAt: now
                    });
                } else if (incomingQty > 0) {
                    incomingBatches.push({
                        batchId: incoming.batchId || new ObjectId().toString(),
                        invoiceNo: data.invoiceNo || (purchaseType === "exchange" ? data.exchangeNo : "") || "",
                        supplierId: supplierId || null,
                        supplierName: supplierName,
                        supplierType: supplierType,
                        purchasePrice: incomingPrice,
                        allocatedExtraCost: incomingAllocatedExtra,
                        remainingExtraCost: incomingAllocatedExtra,
                        warranty: purchaseWarranty,
                        receivedQuantity: incomingQty,
                        remainingQuantity: incomingQty,
                        imeis: incomingImeis,
                        purchaseDate: purchaseDateObj,
                        createdAt: now
                    });
                }

                const incomingVariantId = (incoming.variantId || "").trim();
                const matchIndex = updatedVariants.findIndex((v) => {
                    if (isSimple && updatedVariants.length === 1) return true;
                    const vVariantId = (v.variantId || "").trim();
                    if (incomingVariantId && vVariantId && incomingVariantId === vVariantId) return true;
                    const vTitle = (v.title || "").trim().toLowerCase();
                    if (incomingTitle && vTitle) return incomingTitle === vTitle;
                    const vBarcode = (v.barcode || "").trim().toLowerCase();
                    return Boolean(incomingBarcode && vBarcode && vBarcode === incomingBarcode);
                });

                if (matchIndex !== -1) {
                    const existing = updatedVariants[matchIndex];
                    const existingBatches = Array.isArray(existing.batches) ? [...existing.batches] : [];

                    if (existingBatches.length === 0 && (Number(existing.quantity) || 0) > 0) {
                        const legacyImeis = (Array.isArray(existing.imeis) ? existing.imeis : []).map(item => {
                            if (typeof item === 'string') {
                                const trimmed = item.trim();
                                return trimmed ? { imei1: trimmed, imei2: "" } : null;
                            }
                            if (item && typeof item === 'object') {
                                const im1 = (item.imei1 || item.imei || "").trim();
                                const im2 = (item.imei2 || "").trim();
                                return im1 ? { imei1: im1, imei2: im2 } : null;
                            }
                            return null;
                        }).filter(Boolean);

                        existingBatches.push({
                            batchId: new ObjectId().toString(),
                            invoiceNo: "INITIAL-STOCK",
                            supplierId: null,
                            purchasePrice: Number(existing.purchasePrice) || 0,
                            receivedQuantity: Number(existing.quantity) || 0,
                            remainingQuantity: Number(existing.quantity) || 0,
                            imeis: legacyImeis,
                            purchaseDate: existing.createdAt ? new Date(existing.createdAt) : new Date(),
                            createdAt: new Date()
                        });
                    }
                    if (incomingBatches.length > 0) {
                        existingBatches.push(...incomingBatches);
                    }

                    const seen = new Set();
                    const allActiveImeis = [];
                    for (const b of existingBatches) {
                        if (Array.isArray(b.imeis)) {
                            for (const item of b.imeis) {
                                let im1 = "";
                                let im2 = "";
                                if (typeof item === 'string') {
                                    im1 = item.trim();
                                } else if (item && typeof item === 'object') {
                                    im1 = (item.imei1 || item.imei || "").trim();
                                    im2 = (item.imei2 || "").trim();
                                }
                                if (im1 && !seen.has(im1.toLowerCase())) {
                                    seen.add(im1.toLowerCase());
                                    allActiveImeis.push({ imei1: im1, imei2: im2 });
                                }
                            }
                        }
                    }

                    const { purchasePrice, lastPurchasePrice, ...cleanedExisting } = existing;
                    const existingVariantId = existing.variantId || incomingVariantId || await generateVariantId(assignedPurchaseIds);
                    assignedPurchaseIds.add(existingVariantId);

                    updatedVariants[matchIndex] = {
                        variantId: existingVariantId,
                        ...cleanedExisting,
                        title: existing.title || incoming.title || (isSimple ? "Standard" : ""),
                        combination: existing.combination || incoming.combination || [],
                        quantity: (Number(existing.quantity) || 0) + incomingQty,
                        retailPrice: Number(incoming.retailPrice) || existing.retailPrice || 0,
                        mrp: Number(incoming.mrp) || existing.mrp || 0,
                        barcode: incoming.barcode || existing.barcode || "",
                        batches: existingBatches,
                        imeis: allActiveImeis,
                        updatedAt: new Date()
                    };
                } else {
                    const newVariantId = incomingVariantId || await generateVariantId(assignedPurchaseIds);
                    assignedPurchaseIds.add(newVariantId);

                    updatedVariants.push({
                        variantId: newVariantId,
                        title: incoming.title || (isSimple ? "Standard" : ""),
                        combination: Array.isArray(incoming.combination) ? incoming.combination : [],
                        attributes: Array.isArray(incoming.attributes) ? incoming.attributes : [],
                        barcode: incoming.barcode || "",
                        retailPrice: Number(incoming.retailPrice) || 0,
                        mrp: Number(incoming.mrp) || 0,
                        quantity: incomingQty,
                        batches: incomingBatches,
                        imeis: incomingImeis,
                        createdAt: new Date(),
                        updatedAt: new Date()
                    });
                }
            }

            const hasImeiUpdate = data.hasImei === true ? { hasImei: true } : {};
            const hasExplicitWarranty = data.warranty !== undefined && data.warranty !== null && data.warranty !== "";
            const warrantyUpdate = purchaseWarranty > 0
                ? { warranty: purchaseWarranty }
                : (hasExplicitWarranty && !anyTakeBackRequested ? { warranty: 0 } : {});
            const nextTotalStock = updatedVariants.reduce(
                (sum, v) => sum + (Number(v.quantity) || 0),
                0
            );

            await productCollection.updateOne(productQuery, {
                $set: {
                    variants: updatedVariants,
                    quantity: nextTotalStock,
                    ...hasImeiUpdate,
                    ...warrantyUpdate,
                    updatedAt: new Date()
                }
            });
        }

        // 7b. Apply leftover supplier credit FIFO across supplier's open unpaid purchases (when unlocked price < prev paid)
        let supplierCreditAppliedToDues = 0;
        if (leftoverSupplierCredit > 0 && result?.insertedId && (supplierId || supplierName)) {
            let remCredit = leftoverSupplierCredit;
            const supOr = [];
            if (supplierId) {
                supOr.push(
                    { supplierId },
                    { supplierId: supplierId.toString() },
                    { "supplier.supplierId": supplierId },
                    { "supplier.supplierId": supplierId.toString() }
                );
            }
            if (supplierName) {
                const escapedSup = supplierName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                const supRegex = new RegExp(`^${escapedSup}$`, 'i');
                supOr.push({ supplierName: supRegex }, { supplier: supRegex }, { "supplier.name": supRegex });
            }
            if (supOr.length > 0) {
                const unpaidPurchases = await purchaseCollection
                    .find({
                        $and: [
                            { _id: { $ne: result.insertedId } },
                            { $or: supOr },
                            { isExchange: { $ne: true } },
                            { purchaseType: { $ne: "exchange" } },
                            { dueAmount: { $gt: 0 } }
                        ]
                    })
                    .sort({ purchaseDate: 1, createdAt: 1, _id: 1 })
                    .toArray();

                for (const up of unpaidPurchases) {
                    if (remCredit <= 0) break;
                    const upDue = roundMoney(Math.max(0, Number(up.dueAmount) || 0));
                    if (upDue <= 0) continue;
                    const applyAmt = roundMoney(Math.min(upDue, remCredit));
                    const nextDue = roundMoney(Math.max(0, upDue - applyAmt));
                    const upPaid = roundMoney(Math.max(0, Number(up.paidAmount) || 0));
                    const nextStatus = nextDue === 0 ? "paid" : (upPaid > 0 ? "partial" : "due");
                    await purchaseCollection.updateOne(
                        { _id: up._id },
                        {
                            $set: {
                                dueAmount: nextDue,
                                dueAdjusted: roundMoney((Number(up.dueAdjusted) || 0) + applyAmt),
                                refundAmount: roundMoney((Number(up.refundAmount) || 0) + applyAmt),
                                paymentStatus: nextStatus,
                                updatedAt: now
                            }
                        }
                    );
                    supplierCreditAppliedToDues = roundMoney(supplierCreditAppliedToDues + applyAmt);
                    remCredit = roundMoney(Math.max(0, remCredit - applyAmt));
                }

                await purchaseCollection.updateOne(
                    { _id: result.insertedId },
                    {
                        $set: {
                            supplierCreditAppliedToDues,
                            unappliedSupplierCredit: remCredit
                        }
                    }
                );
            }
        }

        // 7c. Settle consumed `sent_to_supplier` return records & sync linked sales
        if (consumedReturnEntries.length > 0 && result?.insertedId) {
            const resolvedDateStr = formatDhakaDateStr(now);
            const saleSyncMap = new Map(); // saleIdStr -> [{ returnNo, status, supplierResolution }]

            for (const item of consumedReturnEntries) {
                const { returnDoc, takeQty, prevUnitCost, shareSendingCost, newUnitPrice, repImeisSlice } = item;
                const liveDoc = await returnCollection.findOne({ _id: returnDoc._id });
                if (!liveDoc || liveDoc.status !== 'sent_to_supplier') continue;

                const curPending = Math.max(1, Number(liveDoc.pendingQuantity ?? liveDoc.quantity) || 1);
                const actualTake = Math.min(takeQty, curPending);
                const remPending = Math.max(0, curPending - actualTake);
                const curRemSending = Math.round(Math.max(0, Number(liveDoc.remainingSendingCost ?? liveDoc.sendingCost) || 0));
                const nextRemSending = Math.max(0, curRemSending - shareSendingCost);
                const priceDiff = roundMoney((newUnitPrice - prevUnitCost) * actualTake);

                const resolutionPayload = {
                    resolutionType: 'replace',
                    resolvedVia: 'new_purchase',
                    purchaseId: result.insertedId,
                    purchaseInvoiceNo: data.invoiceNo || '',
                    resolvedAt: now,
                    resolvedDateStr,
                    quantityTaken: actualTake,
                    prevUnitPurchasePrice: prevUnitCost,
                    newUnitPurchasePrice: newUnitPrice,
                    priceDiffAmount: priceDiff,
                    sendingCostApplied: shareSendingCost,
                    replacementImeis: repImeisSlice,
                    reason: `Received via purchase${data.invoiceNo ? ` #${data.invoiceNo}` : ''}`
                };

                if (remPending === 0) {
                    await returnCollection.updateOne(
                        { _id: liveDoc._id },
                        {
                            $set: {
                                status: 'settled_with_supplier',
                                pendingQuantity: 0,
                                pendingImeis: [],
                                remainingSendingCost: 0,
                                resolutionProfitDelta: 0,
                                supplierResolution: resolutionPayload,
                                updatedAt: now
                            }
                        }
                    );
                    if (liveDoc.saleId && ObjectId.isValid(liveDoc.saleId)) {
                        const sKey = liveDoc.saleId.toString();
                        if (!saleSyncMap.has(sKey)) saleSyncMap.set(sKey, []);
                        saleSyncMap.get(sKey).push({
                            returnNo: liveDoc.returnNo,
                            status: 'settled_with_supplier',
                            supplierResolution: resolutionPayload
                        });
                    }
                } else {
                    const existingPendingImeis = Array.isArray(liveDoc.pendingImeis) && liveDoc.pendingImeis.length > 0
                        ? liveDoc.pendingImeis
                        : (Array.isArray(liveDoc.imeis) ? liveDoc.imeis : []);
                    const nextPendingImeis = existingPendingImeis.slice(actualTake);
                    await returnCollection.updateOne(
                        { _id: liveDoc._id },
                        {
                            $set: {
                                status: 'sent_to_supplier',
                                pendingQuantity: remPending,
                                pendingImeis: nextPendingImeis,
                                remainingSendingCost: nextRemSending,
                                updatedAt: now
                            },
                            $push: {
                                partialResolutions: resolutionPayload
                            }
                        }
                    );
                }
            }

            for (const [sKey, updates] of saleSyncMap.entries()) {
                const sale = await salesCollection.findOne({ _id: new ObjectId(sKey) });
                if (!sale) continue;
                const updateByNo = new Map(updates.map((u) => [u.returnNo, u]));
                const nextSaleReturns = (Array.isArray(sale.returns) ? sale.returns : []).map((sr) => {
                    const hit = updateByNo.get(sr.returnNo || sr.returnId);
                    if (!hit) return sr;
                    return {
                        ...sr,
                        status: hit.status,
                        supplierResolution: hit.supplierResolution
                    };
                });
                await salesCollection.updateOne(
                    { _id: sale._id },
                    { $set: { returns: nextSaleReturns, updatedAt: now } }
                );
            }
        }

        if (isWholesaleInitialVoucher && initialVoucherNo && result?.insertedId) {
            const supplierDueBefore = roundMoney(prevSupplierDue + totalCost);
            const supplierDueAfter = roundMoney(prevSupplierDue + dueAmount);
            await supplierPaymentCollection.insertOne({
                voucherNo: initialVoucherNo,
                type: "initial_purchase_payment",
                supplierId: supplierId || null,
                supplierName,
                supplierPhone,
                totalAmount: roundMoney(paidAmount),
                paymentMethod,
                paymentDate: purchaseDateObj,
                note: (data.paymentNote || payments[0]?.note || "Initial payment upon purchase").trim().slice(0, 300),
                supplierDueBefore,
                supplierDueAfter,
                paidBy,
                allocations: [
                    {
                        purchaseId: result.insertedId,
                        invoiceNo: data.invoiceNo || "",
                        productName: data.productName || "",
                        paymentId: payments[0]?.paymentId || "",
                        amountPaid: roundMoney(paidAmount),
                        dueBefore: roundMoney(totalCost),
                        dueAfter: roundMoney(dueAmount)
                    }
                ],
                createdAt: now,
                updatedAt: now
            });
        }

        res.send({
            ...result,
            ...(initialVoucherNo ? { voucherNo: initialVoucherNo } : {})
        });
    } catch (err) {
        console.error("Error creating purchase:", err);
        res.status(500).send({ message: "Failed to create purchase" });
    }
};

const updatePurchase = async (req, res) => {
    const { productCollection, purchaseCollection } = getCollections();

    try {
        const { id } = req.params;
        if (!ObjectId.isValid(id)) {
            return res.status(400).send({ message: "Invalid purchase ID format" });
        }

        const existingPurchase = await purchaseCollection.findOne({ _id: new ObjectId(id) });
        if (!existingPurchase) {
            return res.status(404).send({ message: "Purchase record not found" });
        }

        if (existingPurchase.isExchange === true || existingPurchase.purchaseType === "exchange") {
            return res.status(400).send({
                message: "Exchange records cannot be updated via PATCH /purchases/:id. Use PATCH /exchanges/:id or PUT /exchanges/:id/full instead."
            });
        }

        const data = req.body || {};
        if (data.isExchange === true || data.purchaseType === "exchange") {
            return res.status(400).send({
                message: "Cannot convert a purchase record into an exchange via PATCH /purchases/:id."
            });
        }

        const calcTotalProductStock = (variants) =>
            (Array.isArray(variants) ? variants : []).reduce((sum, v) => sum + (Number(v.quantity) || 0), 0);

        // Helper: normalize IMEI entries to { imei1, imei2 }
        const normalizeImeis = (list) =>
            (Array.isArray(list) ? list : [])
                .map((item) => {
                    if (typeof item === "string") {
                        const trimmed = item.trim();
                        return trimmed ? { imei1: trimmed, imei2: "" } : null;
                    }
                    if (item && typeof item === "object") {
                        const im1 = (item.imei1 || item.imei || "").trim();
                        const im2 = (item.imei2 || "").trim();
                        return im1 ? { imei1: im1, imei2: im2 } : null;
                    }
                    return null;
                })
                .filter(Boolean);

        // Helper: rebuild deduplicated active IMEIs from batches
        const rebuildActiveImeis = (batches) => {
            const seen = new Set();
            const active = [];
            for (const b of batches) {
                if (!Array.isArray(b.imeis)) continue;
                for (const item of b.imeis) {
                    let im1 = "";
                    let im2 = "";
                    if (typeof item === "string") {
                        im1 = item.trim();
                    } else if (item && typeof item === "object") {
                        im1 = (item.imei1 || item.imei || "").trim();
                        im2 = (item.imei2 || "").trim();
                    }
                    if (im1 && !seen.has(im1.toLowerCase())) {
                        seen.add(im1.toLowerCase());
                        active.push({ imei1: im1, imei2: im2 });
                    }
                }
            }
            return active;
        };

        // Helper: locate the batch in a product variant that belongs to the old purchase variant
        const findMatchingBatchIndex = (batches, oldPurchase, oldVar) => {
            if (!Array.isArray(batches) || batches.length === 0) return -1;

            // 1. Direct batchId match if present on oldVar
            if (oldVar?.batchId) {
                const byBatchId = batches.findIndex((b) => b.batchId === oldVar.batchId);
                if (byBatchId !== -1) return byBatchId;
            }

            const oldInvoice = (oldPurchase.invoiceNo || (oldPurchase.purchaseType === "exchange" ? oldPurchase.exchangeNo : "") || "").trim().toLowerCase();
            const oldSupId = oldPurchase.supplierId ? oldPurchase.supplierId.toString() : "";
            const oldSupName = (oldPurchase.supplierName || oldPurchase.supplier?.name || "").trim().toLowerCase();
            const oldPrice = Number(oldVar?.purchasePrice) || 0;
            const oldQty = Number(oldVar?.quantity) || 0;
            const oldImeiSet = new Set(
                normalizeImeis(oldVar?.imeis).map((x) => x.imei1.toLowerCase())
            );

            // 2. Match by IMEI overlap if the variant has IMEIs
            if (oldImeiSet.size > 0) {
                const byImei = batches.findIndex((b) => {
                    const bImeis = normalizeImeis(b.imeis);
                    return bImeis.some((x) => oldImeiSet.has(x.imei1.toLowerCase()));
                });
                if (byImei !== -1) return byImei;
            }

            // 3. Exact match on invoiceNo + supplier + price + receivedQuantity
            const exact = batches.findIndex((b) => {
                const bInv = (b.invoiceNo || "").trim().toLowerCase();
                const bSupId = b.supplierId ? b.supplierId.toString() : "";
                const bSupName = (b.supplierName || "").trim().toLowerCase();
                const invMatch = oldInvoice ? bInv === oldInvoice : bInv === "";
                const supMatch = (oldSupId && bSupId === oldSupId) || (oldSupName && bSupName === oldSupName) || (!oldSupId && !oldSupName);
                return invMatch && supMatch && Number(b.purchasePrice) === oldPrice && Number(b.receivedQuantity) === oldQty;
            });
            if (exact !== -1) return exact;

            // 4. Match on non-empty invoiceNo alone (if unique or first match)
            if (oldInvoice) {
                const byInv = batches.findIndex((b) => (b.invoiceNo || "").trim().toLowerCase() === oldInvoice);
                if (byInv !== -1) return byInv;
            }

            // 5. Fallback: match by supplier + purchasePrice + receivedQuantity
            return batches.findIndex((b) => {
                const bSupId = b.supplierId ? b.supplierId.toString() : "";
                const bSupName = (b.supplierName || "").trim().toLowerCase();
                const supMatch = (oldSupId && bSupId === oldSupId) || (oldSupName && bSupName === oldSupName);
                return supMatch && Number(b.purchasePrice) === oldPrice && Number(b.receivedQuantity) === oldQty;
            });
        };

        // Helper: find a product variant matching a purchase variant
        const findProductVariantIndex = (productVariants, targetVar, isSimple) => {
            if (isSimple && productVariants.length === 1) return 0;
            const targetVariantId = (targetVar?.variantId || "").trim();
            const targetTitle = (targetVar?.title || "").trim().toLowerCase();
            const targetBarcode = (targetVar?.barcode || "").trim().toLowerCase();

            return productVariants.findIndex((v) => {
                const vVariantId = (v.variantId || "").trim();
                if (targetVariantId && vVariantId && targetVariantId === vVariantId) return true;
                const vTitle = (v.title || "").trim().toLowerCase();
                if (targetTitle && vTitle) return targetTitle === vTitle;
                const vBarcode = (v.barcode || "").trim().toLowerCase();
                return Boolean(targetBarcode && vBarcode && vBarcode === targetBarcode);
            });
        };

        // 1. Origin & Basic Fields
        const updatedFields = {};

        const purchaseType = data.purchaseType !== undefined
            ? data.purchaseType
            : (existingPurchase.purchaseType || (existingPurchase.isExchange ? "exchange" : "wholesale"));
        updatedFields.purchaseType = purchaseType;
        updatedFields.isExchange = data.isExchange !== undefined
            ? Boolean(data.isExchange || purchaseType === "exchange")
            : Boolean(existingPurchase.isExchange || purchaseType === "exchange");

        if (data.exchangeId !== undefined) {
            updatedFields.exchangeId = data.exchangeId && ObjectId.isValid(data.exchangeId) ? new ObjectId(data.exchangeId) : null;
        }
        if (data.exchangeNo !== undefined) {
            updatedFields.exchangeNo = data.exchangeNo || null;
        }

        if (data.invoiceNo !== undefined) updatedFields.invoiceNo = typeof data.invoiceNo === "string" ? data.invoiceNo.trim() : data.invoiceNo;
        if (data.purchaseDate !== undefined) {
            updatedFields.purchaseDate = resolveDhakaBusinessDate(
                data.purchaseDate,
                existingPurchase.purchaseDate || existingPurchase.createdAt || new Date()
            );
        }
        if (data.condition !== undefined) updatedFields.condition = data.condition;
        if (data.warranty !== undefined) updatedFields.warranty = Number(data.warranty) || 0;
        const effectiveWarranty = data.warranty !== undefined
            ? Math.max(0, Math.round(Number(data.warranty) || 0))
            : Math.max(0, Math.round(Number(existingPurchase.warranty) || 0));
        const shouldSyncWarrantyToProduct = data.warranty !== undefined || effectiveWarranty > 0;
        if (data.notes !== undefined) {
            updatedFields.notes = typeof data.notes === "string" ? data.notes.trim() : data.notes;
        }
        if (data.hasImei !== undefined) updatedFields.hasImei = Boolean(data.hasImei);
        if (data.productType !== undefined) updatedFields.productType = data.productType;
        if (data.productName !== undefined) updatedFields.productName = data.productName;
        if (data.variantTypes !== undefined) updatedFields.variantTypes = Array.isArray(data.variantTypes) ? data.variantTypes : [];
        if (data.variantAttributes !== undefined) updatedFields.variantAttributes = Array.isArray(data.variantAttributes) ? data.variantAttributes : [];

        // Target productId handling
        const oldProductIdStr = existingPurchase.productId ? existingPurchase.productId.toString() : "";
        const newProductIdRaw = data.productId !== undefined ? data.productId : existingPurchase.productId;
        const newProductIdStr = newProductIdRaw ? newProductIdRaw.toString() : "";
        const productChanged = Boolean(data.productId !== undefined && newProductIdStr !== oldProductIdStr);

        if (data.productId !== undefined) {
            if (newProductIdStr && !ObjectId.isValid(newProductIdStr)) {
                return res.status(400).send({ message: "Invalid productId format" });
            }
            updatedFields.productId = newProductIdStr || existingPurchase.productId;
        }

        // 2. Supplier Normalization (merge with existing supplier if partially provided)
        const existingSup = existingPurchase.supplier && typeof existingPurchase.supplier === "object"
            ? existingPurchase.supplier
            : {
                supplierId: existingPurchase.supplierId || null,
                type: purchaseType === "exchange" ? "customer" : "vendor",
                name: existingPurchase.supplierName || (typeof existingPurchase.supplier === "string" ? existingPurchase.supplier : ""),
                phone: "",
                nid: "",
                address: ""
            };

        const rawSup = data.supplier && typeof data.supplier === "object" ? data.supplier : {};
        const supIdInput = rawSup.supplierId !== undefined
            ? rawSup.supplierId
            : (data.supplierId !== undefined ? data.supplierId : existingSup.supplierId);
        const supplierId = supIdInput && ObjectId.isValid(supIdInput) ? new ObjectId(supIdInput) : null;
        const supplierType = rawSup.type !== undefined ? rawSup.type : (existingSup.type || (purchaseType === "exchange" ? "customer" : "vendor"));
        const supplierNameInput = rawSup.name !== undefined
            ? rawSup.name
            : (data.supplierName !== undefined ? data.supplierName : (typeof data.supplier === "string" ? data.supplier : existingSup.name));
        const supplierName = (supplierNameInput || (supplierType === "customer" ? "Walk-In Customer" : "Wholesale Vendor")).trim();
        const supplierPhone = (rawSup.phone !== undefined ? rawSup.phone : (data.supplierPhone !== undefined ? data.supplierPhone : existingSup.phone || "")).trim();
        const supplierNid = (rawSup.nid !== undefined ? rawSup.nid : (data.supplierNid !== undefined ? data.supplierNid : existingSup.nid || "")).trim();
        const supplierAddress = (rawSup.address !== undefined ? rawSup.address : (data.supplierAddress !== undefined ? data.supplierAddress : existingSup.address || "")).trim();

        const hasSupplierUpdate =
            data.supplier !== undefined ||
            data.supplierId !== undefined ||
            data.supplierName !== undefined ||
            data.supplierPhone !== undefined ||
            data.supplierNid !== undefined ||
            data.supplierAddress !== undefined;

        if (hasSupplierUpdate) {
            updatedFields.supplier = {
                supplierId,
                type: supplierType,
                name: supplierName,
                phone: supplierPhone,
                nid: supplierNid,
                address: supplierAddress
            };
            updatedFields.supplierId = supplierId;
            updatedFields.supplierName = supplierName;
        }

        // Effective values for batch syncing & calculations
        const effectiveInvoiceNo = updatedFields.invoiceNo !== undefined ? updatedFields.invoiceNo : (existingPurchase.invoiceNo || "");
        const effectivePurchaseDate = updatedFields.purchaseDate !== undefined ? updatedFields.purchaseDate : existingPurchase.purchaseDate;
        const effectivePurchaseType = updatedFields.purchaseType;
        const effectiveExchangeNo = updatedFields.exchangeNo !== undefined ? updatedFields.exchangeNo : existingPurchase.exchangeNo;
        const effectiveSupplierId = hasSupplierUpdate ? supplierId : existingPurchase.supplierId;
        const effectiveSupplierName = hasSupplierUpdate ? supplierName : (existingPurchase.supplierName || existingSup.name || "Wholesale Vendor");
        const effectiveSupplierType = hasSupplierUpdate ? supplierType : (existingSup.type || "vendor");
        const effectiveHasImei = updatedFields.hasImei !== undefined ? updatedFields.hasImei : Boolean(existingPurchase.hasImei);
        const effectiveProductType = updatedFields.productType !== undefined ? updatedFields.productType : existingPurchase.productType;

        // 3. Variants Normalization
        const oldVariants = Array.isArray(existingPurchase.variants) ? existingPurchase.variants : [];
        const variantsProvided = Array.isArray(data.variants);
        const assignedVariantIds = new Set(
            oldVariants.map((v) => v.variantId).filter(Boolean)
        );

        const nextVariants = variantsProvided
            ? await Promise.all(
                data.variants.map(async (v) => {
                    const variantId = v.variantId || await generateVariantId(assignedVariantIds);
                    assignedVariantIds.add(variantId);
                    const normalizedImeis = normalizeImeis(v.imeis);
                    const seenVariantImei1 = new Set();
                    for (const imeiObj of normalizedImeis) {
                        const key = imeiObj.imei1.toLowerCase();
                        if (seenVariantImei1.has(key)) {
                            const dupErr = new Error(`Duplicate IMEI "${imeiObj.imei1}" in "${v.title || "variant"}".`);
                            dupErr.statusCode = 400;
                            throw dupErr;
                        }
                        seenVariantImei1.add(key);
                    }
                    const qty = v.quantity !== undefined && v.quantity !== ""
                        ? Number(v.quantity)
                        : (effectiveHasImei ? normalizedImeis.length : 0);

                    return {
                        ...v,
                        variantId,
                        title: v.title || (effectiveProductType === "simple" ? "Standard" : (Array.isArray(v.combination) ? v.combination.join(" / ") : "")),
                        combination: Array.isArray(v.combination) ? v.combination : [],
                        attributes: Array.isArray(v.attributes) ? v.attributes : [],
                        barcode: typeof v.barcode === "string" ? v.barcode.trim() : (v.barcode || ""),
                        purchasePrice: Number(v.purchasePrice) || 0,
                        retailPrice: Number(v.retailPrice) || 0,
                        mrp: Number(v.mrp) || 0,
                        imeis: normalizedImeis,
                        quantity: Number.isNaN(qty) ? 0 : qty,
                        returnedQuantity: Number(v.returnedQuantity) || 0,
                        returnedImeis: Array.isArray(v.returnedImeis) ? v.returnedImeis : []
                    };
                })
            )
            : oldVariants.map((v) => ({ ...v }));

        const shippingCost = data.shippingCost !== undefined ? (Number(data.shippingCost) || 0) : (Number(existingPurchase.shippingCost) || 0);
        const extraCost = data.extraCost !== undefined ? (Number(data.extraCost) || 0) : (Number(existingPurchase.extraCost) || 0);
        const totalExtraPool = calcPurchaseExtraPool({
            isExchange: updatedFields.isExchange,
            purchaseType: effectivePurchaseType,
            shippingCost,
            extraCost
        });
        const variantExtraShares = allocateExtraAcrossVariants(nextVariants, totalExtraPool);
        for (let idx = 0; idx < nextVariants.length; idx++) {
            nextVariants[idx].allocatedExtraCost = variantExtraShares[idx] || 0;
        }

        // 4. Sync with productCollection (when variants, productId, or batch metadata changed)
        const extraFeesChanged = data.shippingCost !== undefined || data.extraCost !== undefined;
        const batchMetaChanged =
            data.invoiceNo !== undefined ||
            data.purchaseDate !== undefined ||
            hasSupplierUpdate ||
            extraFeesChanged;

        if (variantsProvided || productChanged || batchMetaChanged) {
            const batchInvoiceNo = effectiveInvoiceNo || (effectivePurchaseType === "exchange" ? effectiveExchangeNo : "") || "";
            const batchDateObj = resolveDhakaBusinessDate(
                effectivePurchaseDate,
                existingPurchase.createdAt || new Date()
            );

            if (productChanged) {
                let newProduct = null;
                if (newProductIdStr && ObjectId.isValid(newProductIdStr)) {
                    newProduct = await productCollection.findOne(
                        { _id: new ObjectId(newProductIdStr) },
                        { projection: { variants: 1, productType: 1 } }
                    );

                    if (!newProduct) {
                        return res.status(404).send({ message: "Target product not found" });
                    }
                }

                // Remove old batches from old product (if unsold)
                if (oldProductIdStr && ObjectId.isValid(oldProductIdStr)) {
                    const oldProduct = await productCollection.findOne(
                        { _id: new ObjectId(oldProductIdStr) },
                        { projection: { variants: 1, productType: 1 } }
                    );

                    if (oldProduct) {
                        const oldProdVariants = Array.isArray(oldProduct.variants) ? [...oldProduct.variants] : [];
                        const isOldSimple = oldProduct.productType === "simple" || existingPurchase.productType === "simple";

                        for (const oldVar of oldVariants) {
                            const pvIdx = findProductVariantIndex(oldProdVariants, oldVar, isOldSimple);
                            if (pvIdx === -1) continue;

                            const pv = oldProdVariants[pvIdx];
                            const batches = Array.isArray(pv.batches) ? [...pv.batches] : [];
                            const bIdx = findMatchingBatchIndex(batches, existingPurchase, oldVar);

                            if (bIdx !== -1) {
                                const oldBatch = batches[bIdx];
                                const soldQty = Math.max(0, (Number(oldBatch.receivedQuantity) || 0) - (Number(oldBatch.remainingQuantity) || 0));
                                if (soldQty > 0) {
                                    return res.status(400).send({
                                        message: `Cannot change product because ${soldQty} unit(s) of "${oldVar.title || "variant"}" from this purchase have already been sold.`
                                    });
                                }
                                batches.splice(bIdx, 1);
                                const nextProdQty = Math.max(0, (Number(pv.quantity) || 0) - (Number(oldBatch.remainingQuantity) || 0));
                                oldProdVariants[pvIdx] = {
                                    ...pv,
                                    quantity: nextProdQty,
                                    batches,
                                    imeis: rebuildActiveImeis(batches),
                                    updatedAt: new Date()
                                };
                            }
                        }

                        await productCollection.updateOne(
                            { _id: new ObjectId(oldProductIdStr) },
                            {
                                $set: {
                                    variants: oldProdVariants,
                                    quantity: calcTotalProductStock(oldProdVariants),
                                    updatedAt: new Date()
                                }
                            }
                        );
                    }
                }

                // Add incoming variants as new batches to the new product
                if (newProduct) {
                    const newProdVariants = Array.isArray(newProduct.variants) ? [...newProduct.variants] : [];
                    const isNewSimple = newProduct.productType === "simple" || effectiveProductType === "simple";

                    for (const incoming of nextVariants) {
                        const incomingQty = Number(incoming.quantity) || 0;
                        const batchId = incoming.batchId || new ObjectId().toString();
                        incoming.batchId = batchId;

                        const incomingAllocatedExtra = Math.round(Math.max(0, Number(incoming.allocatedExtraCost) || 0));
                        const newBatch = {
                            batchId,
                            invoiceNo: batchInvoiceNo,
                            supplierId: effectiveSupplierId || null,
                            supplierName: effectiveSupplierName,
                            supplierType: effectiveSupplierType,
                            purchasePrice: Number(incoming.purchasePrice) || 0,
                            allocatedExtraCost: incomingAllocatedExtra,
                            remainingExtraCost: incomingQty > 0 ? incomingAllocatedExtra : 0,
                            warranty: effectiveWarranty,
                            receivedQuantity: incomingQty,
                            remainingQuantity: incomingQty,
                            imeis: incoming.imeis,
                            purchaseDate: batchDateObj,
                            createdAt: new Date()
                        };

                        const matchIdx = findProductVariantIndex(newProdVariants, incoming, isNewSimple);
                        if (matchIdx !== -1) {
                            const existingVar = newProdVariants[matchIdx];
                            const existingBatches = Array.isArray(existingVar.batches) ? [...existingVar.batches] : [];
                            if (incomingQty > 0) {
                                existingBatches.push(newBatch);
                            }
                            const { purchasePrice, lastPurchasePrice, ...cleanedExisting } = existingVar;
                            newProdVariants[matchIdx] = {
                                variantId: existingVar.variantId || incoming.variantId,
                                ...cleanedExisting,
                                title: existingVar.title || incoming.title || (isNewSimple ? "Standard" : ""),
                                combination: existingVar.combination || incoming.combination || [],
                                quantity: (Number(existingVar.quantity) || 0) + incomingQty,
                                retailPrice: Number(incoming.retailPrice) || existingVar.retailPrice || 0,
                                mrp: Number(incoming.mrp) || existingVar.mrp || 0,
                                barcode: incoming.barcode || existingVar.barcode || "",
                                batches: existingBatches,
                                imeis: rebuildActiveImeis(existingBatches),
                                updatedAt: new Date()
                            };
                        } else {
                            newProdVariants.push({
                                variantId: incoming.variantId,
                                title: incoming.title || (isNewSimple ? "Standard" : ""),
                                combination: Array.isArray(incoming.combination) ? incoming.combination : [],
                                attributes: Array.isArray(incoming.attributes) ? incoming.attributes : [],
                                barcode: incoming.barcode || "",
                                retailPrice: Number(incoming.retailPrice) || 0,
                                mrp: Number(incoming.mrp) || 0,
                                quantity: incomingQty,
                                batches: incomingQty > 0 ? [newBatch] : [],
                                imeis: incoming.imeis,
                                createdAt: new Date(),
                                updatedAt: new Date()
                            });
                        }
                    }

                    await productCollection.updateOne(
                        { _id: new ObjectId(newProductIdStr) },
                        {
                            $set: {
                                variants: newProdVariants,
                                quantity: calcTotalProductStock(newProdVariants),
                                ...(effectiveHasImei ? { hasImei: true } : {}),
                                ...(shouldSyncWarrantyToProduct ? { warranty: effectiveWarranty } : {}),
                                updatedAt: new Date()
                            }
                        }
                    );
                }
            } else if (oldProductIdStr && ObjectId.isValid(oldProductIdStr)) {
                // Same product: update matching batches, remove deleted variant batches, add new variant batches
                const product = await productCollection.findOne(
                    { _id: new ObjectId(oldProductIdStr) },
                    { projection: { variants: 1, productType: 1 } }
                );

                if (product) {
                    const prodVariants = Array.isArray(product.variants) ? [...product.variants] : [];
                    const isSimple = product.productType === "simple" || effectiveProductType === "simple";
                    const matchedOldVariantKeys = new Set();

                    // Match old -> new helper
                    const findOldVariant = (incoming) => {
                        return oldVariants.find((ov, idx) => {
                            if (matchedOldVariantKeys.has(idx)) return false;
                            if (incoming.variantId && ov.variantId && incoming.variantId === ov.variantId) return true;
                            const inTitle = (incoming.title || "").trim().toLowerCase();
                            const ovTitle = (ov.title || "").trim().toLowerCase();
                            if (inTitle && ovTitle) return inTitle === ovTitle;
                            const inBar = (incoming.barcode || "").trim().toLowerCase();
                            const ovBar = (ov.barcode || "").trim().toLowerCase();
                            return Boolean(inBar && ovBar && inBar === ovBar);
                        });
                    };

                    // First validate all updates/removals before mutating DB
                    for (const incoming of nextVariants) {
                        const oldVar = findOldVariant(incoming);
                        const oldVarIdx = oldVar ? oldVariants.indexOf(oldVar) : -1;
                        if (oldVarIdx !== -1) matchedOldVariantKeys.add(oldVarIdx);

                        const targetIdx = findProductVariantIndex(prodVariants, oldVar || incoming, isSimple);
                        if (oldVar && targetIdx !== -1) {
                            const pv = prodVariants[targetIdx];
                            const batches = Array.isArray(pv.batches) ? [...pv.batches] : [];
                            const bIdx = findMatchingBatchIndex(batches, existingPurchase, oldVar);

                            if (bIdx !== -1) {
                                const oldBatch = batches[bIdx];
                                const oldReceived = Number(oldBatch.receivedQuantity) || 0;
                                const oldRemaining = Number(oldBatch.remainingQuantity) || 0;
                                const soldQty = Math.max(0, oldReceived - oldRemaining);
                                const newQty = Number(incoming.quantity) || 0;

                                if (variantsProvided && newQty < soldQty) {
                                    const lockedLabel = Number(oldVar?.returnedQuantity) > 0
                                        ? "already sold or returned"
                                        : "already sold";
                                    return res.status(400).send({
                                        message: `Quantity for "${incoming.title || "variant"}" cannot be less than ${soldQty} (${lockedLabel}).`
                                    });
                                }

                                let nextBatchImeis = oldBatch.imeis;
                                if (variantsProvided) {
                                    if (soldQty > 0) {
                                        const oldPurchasedImeis = normalizeImeis(oldVar.imeis);
                                        const oldBatchActiveImeis = normalizeImeis(oldBatch.imeis);
                                        const activeBatchImeiSet = new Set(oldBatchActiveImeis.map((x) => x.imei1.toLowerCase()));
                                        const soldImeis = oldPurchasedImeis.filter((x) => !activeBatchImeiSet.has(x.imei1.toLowerCase()));
                                        const soldImei1Set = new Set(soldImeis.map((x) => x.imei1.toLowerCase()));

                                        if (soldImeis.length > 0) {
                                            const incomingImei1Set = new Set(incoming.imeis.map((x) => x.imei1.toLowerCase()));
                                            const missingSoldImeis = soldImeis.filter((x) => !incomingImei1Set.has(x.imei1.toLowerCase()));
                                            if (missingSoldImeis.length > 0) {
                                                return res.status(400).send({
                                                    message: `Cannot remove or alter already-sold IMEI(s) (${missingSoldImeis.map((x) => x.imei1).join(", ")}) for "${incoming.title || "variant"}".`
                                                });
                                            }
                                            nextBatchImeis = incoming.imeis.filter((x) => !soldImei1Set.has(x.imei1.toLowerCase()));
                                        } else {
                                            nextBatchImeis = incoming.imeis;
                                        }

                                        const newRemaining = Math.max(0, newQty - soldQty);
                                        if ((effectiveHasImei || oldBatchActiveImeis.length > 0 || soldImeis.length > 0) && nextBatchImeis.length > newRemaining) {
                                            return res.status(400).send({
                                                message: `Active IMEI count (${nextBatchImeis.length}) exceeds remaining unsold quantity (${newRemaining}) for "${incoming.title || "variant"}".`
                                            });
                                        }
                                    } else {
                                        nextBatchImeis = incoming.imeis;
                                    }
                                }

                                const nextRecQty = variantsProvided ? newQty : oldReceived;
                                const nextRemQty = variantsProvided ? Math.max(0, newQty - soldQty) : oldRemaining;
                                const reconciledExtra = reconcileBatchExtraOnPurchaseEdit(
                                    oldBatch,
                                    incoming.allocatedExtraCost,
                                    nextRecQty,
                                    nextRemQty
                                );
                                const updatedBatch = {
                                    ...oldBatch,
                                    invoiceNo: batchInvoiceNo,
                                    supplierId: effectiveSupplierId || null,
                                    supplierName: effectiveSupplierName,
                                    supplierType: effectiveSupplierType,
                                    purchasePrice: Number(incoming.purchasePrice) || 0,
                                    ...reconciledExtra,
                                    warranty: effectiveWarranty,
                                    receivedQuantity: nextRecQty,
                                    remainingQuantity: nextRemQty,
                                    imeis: nextBatchImeis,
                                    purchaseDate: batchDateObj,
                                    updatedAt: new Date()
                                };
                                incoming.batchId = oldBatch.batchId;
                                batches[bIdx] = updatedBatch;

                                const qtyDelta = variantsProvided ? (updatedBatch.remainingQuantity - oldRemaining) : 0;
                                const { purchasePrice, lastPurchasePrice, ...cleanedPv } = pv;
                                prodVariants[targetIdx] = {
                                    ...cleanedPv,
                                    title: variantsProvided ? (incoming.title || pv.title) : pv.title,
                                    barcode: variantsProvided ? (incoming.barcode || pv.barcode) : pv.barcode,
                                    retailPrice: variantsProvided ? (Number(incoming.retailPrice) || pv.retailPrice || 0) : pv.retailPrice,
                                    mrp: variantsProvided ? (Number(incoming.mrp) || pv.mrp || 0) : pv.mrp,
                                    quantity: Math.max(0, (Number(pv.quantity) || 0) + qtyDelta),
                                    batches,
                                    imeis: rebuildActiveImeis(batches),
                                    updatedAt: new Date()
                                };
                            } else if (variantsProvided) {
                                // Batch wasn't found previously; append as a new batch
                                const newQty = Number(incoming.quantity) || 0;
                                const batchId = incoming.batchId || new ObjectId().toString();
                                incoming.batchId = batchId;
                                const incomingAllocatedExtra = Math.round(Math.max(0, Number(incoming.allocatedExtraCost) || 0));
                                const newBatch = {
                                    batchId,
                                    invoiceNo: batchInvoiceNo,
                                    supplierId: effectiveSupplierId || null,
                                    supplierName: effectiveSupplierName,
                                    supplierType: effectiveSupplierType,
                                    purchasePrice: Number(incoming.purchasePrice) || 0,
                                    allocatedExtraCost: incomingAllocatedExtra,
                                    remainingExtraCost: newQty > 0 ? incomingAllocatedExtra : 0,
                                    warranty: effectiveWarranty,
                                    receivedQuantity: newQty,
                                    remainingQuantity: newQty,
                                    imeis: incoming.imeis,
                                    purchaseDate: batchDateObj,
                                    createdAt: new Date()
                                };
                                if (newQty > 0) batches.push(newBatch);
                                const { purchasePrice, lastPurchasePrice, ...cleanedPv } = pv;
                                prodVariants[targetIdx] = {
                                    ...cleanedPv,
                                    barcode: incoming.barcode || pv.barcode,
                                    retailPrice: Number(incoming.retailPrice) || pv.retailPrice || 0,
                                    mrp: Number(incoming.mrp) || pv.mrp || 0,
                                    quantity: (Number(pv.quantity) || 0) + newQty,
                                    batches,
                                    imeis: rebuildActiveImeis(batches),
                                    updatedAt: new Date()
                                };
                            }
                        } else if (variantsProvided) {
                            // Brand new variant added to this purchase
                            const newQty = Number(incoming.quantity) || 0;
                            const batchId = incoming.batchId || new ObjectId().toString();
                            incoming.batchId = batchId;
                            const incomingAllocatedExtra = Math.round(Math.max(0, Number(incoming.allocatedExtraCost) || 0));
                            const newBatch = {
                                batchId,
                                invoiceNo: batchInvoiceNo,
                                supplierId: effectiveSupplierId || null,
                                supplierName: effectiveSupplierName,
                                supplierType: effectiveSupplierType,
                                purchasePrice: Number(incoming.purchasePrice) || 0,
                                allocatedExtraCost: incomingAllocatedExtra,
                                remainingExtraCost: newQty > 0 ? incomingAllocatedExtra : 0,
                                warranty: effectiveWarranty,
                                receivedQuantity: newQty,
                                remainingQuantity: newQty,
                                imeis: incoming.imeis,
                                purchaseDate: batchDateObj,
                                createdAt: new Date()
                            };

                            if (targetIdx !== -1) {
                                const pv = prodVariants[targetIdx];
                                const batches = Array.isArray(pv.batches) ? [...pv.batches] : [];
                                if (newQty > 0) batches.push(newBatch);
                                const { purchasePrice, lastPurchasePrice, ...cleanedPv } = pv;
                                prodVariants[targetIdx] = {
                                    ...cleanedPv,
                                    barcode: incoming.barcode || pv.barcode,
                                    retailPrice: Number(incoming.retailPrice) || pv.retailPrice || 0,
                                    mrp: Number(incoming.mrp) || pv.mrp || 0,
                                    quantity: (Number(pv.quantity) || 0) + newQty,
                                    batches,
                                    imeis: rebuildActiveImeis(batches),
                                    updatedAt: new Date()
                                };
                            } else {
                                prodVariants.push({
                                    variantId: incoming.variantId,
                                    title: incoming.title || (isSimple ? "Standard" : ""),
                                    combination: Array.isArray(incoming.combination) ? incoming.combination : [],
                                    attributes: Array.isArray(incoming.attributes) ? incoming.attributes : [],
                                    barcode: incoming.barcode || "",
                                    retailPrice: Number(incoming.retailPrice) || 0,
                                    mrp: Number(incoming.mrp) || 0,
                                    quantity: newQty,
                                    batches: newQty > 0 ? [newBatch] : [],
                                    imeis: incoming.imeis,
                                    createdAt: new Date(),
                                    updatedAt: new Date()
                                });
                            }
                        }
                    }

                    // Handle removed variants (only if caller sent a new variants array)
                    if (variantsProvided) {
                        for (let i = 0; i < oldVariants.length; i++) {
                            if (matchedOldVariantKeys.has(i)) continue;
                            const removedVar = oldVariants[i];
                            const pvIdx = findProductVariantIndex(prodVariants, removedVar, isSimple);
                            if (pvIdx === -1) continue;

                            const pv = prodVariants[pvIdx];
                            const batches = Array.isArray(pv.batches) ? [...pv.batches] : [];
                            const bIdx = findMatchingBatchIndex(batches, existingPurchase, removedVar);
                            if (bIdx === -1) continue;

                            const oldBatch = batches[bIdx];
                            const soldQty = Math.max(0, (Number(oldBatch.receivedQuantity) || 0) - (Number(oldBatch.remainingQuantity) || 0));
                            if (soldQty > 0) {
                                return res.status(400).send({
                                    message: `Cannot remove "${removedVar.title || "variant"}" because ${soldQty} unit(s) from this purchase have already been sold.`
                                });
                            }

                            batches.splice(bIdx, 1);
                            prodVariants[pvIdx] = {
                                ...pv,
                                quantity: Math.max(0, (Number(pv.quantity) || 0) - (Number(oldBatch.remainingQuantity) || 0)),
                                batches,
                                imeis: rebuildActiveImeis(batches),
                                updatedAt: new Date()
                            };
                        }
                    }

                    await productCollection.updateOne(
                        { _id: new ObjectId(oldProductIdStr) },
                        {
                            $set: {
                                variants: prodVariants,
                                quantity: calcTotalProductStock(prodVariants),
                                ...(effectiveHasImei ? { hasImei: true } : {}),
                                ...(shouldSyncWarrantyToProduct ? { warranty: effectiveWarranty } : {}),
                                updatedAt: new Date()
                            }
                        }
                    );
                }
            }
        }

        if (variantsProvided || extraFeesChanged) {
            updatedFields.variants = nextVariants;
        }

        // 5. Recompute Totals & Costs
        let totalQty = 0;
        let subtotal = 0;
        let totalImeis = 0;
        for (const v of nextVariants) {
            const q = Number(v.quantity) || 0;
            const p = Number(v.purchasePrice) || 0;
            totalQty += q;
            subtotal += q * p;
            if (Array.isArray(v.imeis)) totalImeis += v.imeis.length;
        }

        const includeShippingInTotal = data.includeShippingInTotal !== undefined ? data.includeShippingInTotal === true : existingPurchase.includeShippingInTotal === true;
        const includeExtraInTotal = data.includeExtraInTotal !== undefined ? data.includeExtraInTotal === true : existingPurchase.includeExtraInTotal === true;

        const computedTotalCost = subtotal + (includeShippingInTotal ? shippingCost : 0) + (includeExtraInTotal ? extraCost : 0);
        const totalCost = data.totalCost !== undefined && data.totalCost !== ""
            ? Number(data.totalCost)
            : computedTotalCost;

        updatedFields.totalQuantity = totalQty;
        updatedFields.subtotal = subtotal;
        updatedFields.shippingCost = shippingCost;
        updatedFields.extraCost = extraCost;
        updatedFields.includeShippingInTotal = includeShippingInTotal;
        updatedFields.includeExtraInTotal = includeExtraInTotal;
        updatedFields.totalCost = totalCost;
        updatedFields.totalVariants = nextVariants.length;
        updatedFields.totalImeis = totalImeis;

        // 6. Payment, Due, and Multi-Installment Tracking
        const paymentMethod = data.paymentMethod !== undefined
            ? data.paymentMethod
            : (existingPurchase.paymentMethod || (effectivePurchaseType === "exchange" ? "Exchange" : "Cash"));
        if (data.paymentNote !== undefined) {
            updatedFields.paymentNote = typeof data.paymentNote === "string" ? data.paymentNote.trim() : data.paymentNote;
        }

        const localPaymentIds = new Set(
            (Array.isArray(existingPurchase.payments) ? existingPurchase.payments : [])
                .map((p) => p.paymentId)
                .filter(Boolean)
        );

        let payments = Array.isArray(existingPurchase.payments) ? existingPurchase.payments : [];
        if (Array.isArray(data.payments)) {
            payments = await Promise.all(
                data.payments.map(async (p) => {
                    const paymentId = p.paymentId || await generatePaymentId(localPaymentIds);
                    localPaymentIds.add(paymentId);
                    return {
                        paymentId,
                        amount: Number(p.amount) || 0,
                        method: p.method || paymentMethod,
                        date: p.date ? new Date(p.date) : new Date(),
                        note: p.note || updatedFields.paymentNote || ""
                    };
                })
            );
        }

        const paidAmount = data.paidAmount !== undefined && data.paidAmount !== ""
            ? Math.max(0, Number(data.paidAmount))
            : (Array.isArray(data.payments)
                ? payments.reduce((sum, p) => sum + (Number(p.amount) || 0), 0)
                : (Number(existingPurchase.paidAmount) || 0));

        const existingRefundAmount = Number(existingPurchase.refundAmount) || 0;
        const existingCashRefunded = Number(existingPurchase.cashRefunded) || 0;
        const effectiveNetCost = Math.max(0, totalCost - existingRefundAmount);
        const effectiveNetPaid = Math.max(0, paidAmount - existingCashRefunded);
        const dueAmount = Math.round(Math.max(0, effectiveNetCost - effectiveNetPaid) * 100) / 100;
        const paymentStatus = dueAmount <= 0 ? "paid" : (paidAmount > 0 ? "partial" : "due");

        updatedFields.paymentMethod = paymentMethod;
        updatedFields.payments = payments;
        updatedFields.paidAmount = paidAmount;
        updatedFields.dueAmount = dueAmount;
        updatedFields.paymentStatus = paymentStatus;

        // 7. Timestamp & Persist
        updatedFields.updatedAt = new Date();

        await purchaseCollection.updateOne(
            { _id: new ObjectId(id) },
            { $set: updatedFields }
        );

        const updatedPurchase = await purchaseCollection.findOne({ _id: new ObjectId(id) });

        res.send({
            success: true,
            message: "Purchase updated successfully",
            purchase: updatedPurchase
        });
    } catch (err) {
        if (err.statusCode === 400) {
            return res.status(400).send({ message: err.message });
        }
        console.error("Error updating purchase:", err);
        res.status(500).send({ message: "Failed to update purchase", error: err.message });
    }
};

const payPurchaseDue = async (req, res) => {
    const { purchaseCollection, supplierCollection, supplierPaymentCollection } = getCollections();

    try {
        const id = String(req.params.id || '').trim();
        if (!id) {
            return res.status(400).send({ success: false, message: "Purchase ID is required" });
        }

        const rawAmount = req.body?.amount;
        const parsedAmount = Number(rawAmount);
        if (rawAmount === undefined || rawAmount === null || rawAmount === '' || !Number.isFinite(parsedAmount)) {
            return res.status(400).send({ success: false, message: "A valid payment amount is required" });
        }

        const amount = roundMoney(parsedAmount);
        if (amount <= 0) {
            return res.status(400).send({ success: false, message: "Payment amount must be greater than 0" });
        }

        const requestedMethod = String(req.body?.paymentMethod || '').trim();
        let paymentMethod = "Cash";
        if (requestedMethod) {
            const matchedMethod = ALLOWED_PURCHASE_PAYMENT_METHODS.find(
                (m) => m.toLowerCase() === requestedMethod.toLowerCase()
            );
            if (!matchedMethod) {
                return res.status(400).send({
                    success: false,
                    message: `Invalid payment method "${requestedMethod}". Allowed: ${ALLOWED_PURCHASE_PAYMENT_METHODS.join(", ")}`
                });
            }
            paymentMethod = matchedMethod;
        }

        const note = String(req.body?.note || '').trim().slice(0, 300) || "Supplier due payment";
        const paidBy = normalizePaidBy(req.body?.paidBy);
        const now = new Date();
        const paymentDateObj = req.body?.paymentDate
            ? resolveDhakaBusinessDate(req.body.paymentDate, now)
            : now;

        const query = ObjectId.isValid(id)
            ? { $or: [{ _id: new ObjectId(id) }, { invoiceNo: id }] }
            : { invoiceNo: id };

        const purchase = await purchaseCollection.findOne(query);
        if (!purchase) {
            return res.status(404).send({ success: false, message: "Purchase record not found" });
        }

        if (purchase.isExchange === true || purchase.purchaseType === "exchange") {
            return res.status(400).send({
                success: false,
                message: "Exchange purchases do not support supplier due payments."
            });
        }

        const existingPaid = roundMoney(Math.max(0, Number(purchase.paidAmount) || 0));
        const totalCost = roundMoney(Math.max(0, Number(purchase.totalCost) || 0));
        const existingRefund = roundMoney(Math.max(0, Number(purchase.refundAmount) || 0));
        const existingCashRefunded = roundMoney(Math.max(0, Number(purchase.cashRefunded) || 0));
        const computedDue = roundMoney(
            Math.max(0, Math.max(0, totalCost - existingRefund) - Math.max(0, existingPaid - existingCashRefunded))
        );
        const hasExplicitDue = purchase.dueAmount !== undefined && purchase.dueAmount !== null;
        const currentDue = hasExplicitDue
            ? roundMoney(Math.max(0, Number(purchase.dueAmount) || 0))
            : computedDue;

        if (currentDue <= 0) {
            return res.status(400).send({ success: false, message: "This purchase has no remaining due balance" });
        }

        if (amount > currentDue) {
            return res.status(400).send({
                success: false,
                message: `Payment amount cannot exceed remaining due balance (${currentDue})`
            });
        }

        const newPaidAmount = roundMoney(existingPaid + amount);
        const newDueAmount = roundMoney(Math.max(0, currentDue - amount));
        const newPaymentStatus = newDueAmount === 0 ? "paid" : (newPaidAmount > 0 ? "partial" : "due");

        const [paymentId, voucherNo] = await Promise.all([
            generatePaymentId(),
            generateVoucherNo()
        ]);

        const paymentEntry = {
            paymentId,
            voucherNo,
            type: "supplier_due_payment",
            method: paymentMethod,
            amount,
            date: paymentDateObj,
            note,
            remainingDue: newDueAmount,
            paidBy: paidBy.name
        };

        // Compute supplier metadata & total supplier due before payment
        const supRawId = purchase.supplierId || purchase.supplier?.supplierId || null;
        const supObjId = supRawId && ObjectId.isValid(supRawId) ? new ObjectId(supRawId) : null;
        const supName = String(
            purchase.supplierName ||
            purchase.supplier?.name ||
            (typeof purchase.supplier === "string" ? purchase.supplier : "") ||
            "Wholesale Vendor"
        ).trim();
        let supplierPhone = String(purchase.supplier?.phone || "").trim();

        let supplierDoc = null;
        if (supObjId) {
            supplierDoc = await supplierCollection.findOne(
                { _id: supObjId },
                { projection: { name: 1, phone: 1 } }
            );
            if (supplierDoc?.phone && !supplierPhone) {
                supplierPhone = String(supplierDoc.phone).trim();
            }
        }

        const supOr = [];
        if (supObjId) {
            supOr.push(
                { supplierId: supObjId },
                { supplierId: supObjId.toString() },
                { "supplier.supplierId": supObjId },
                { "supplier.supplierId": supObjId.toString() }
            );
        }
        if (supName) {
            const escaped = supName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const supRegex = new RegExp(`^${escaped}$`, 'i');
            supOr.push({ supplierName: supRegex }, { supplier: supRegex }, { "supplier.name": supRegex });
        }

        let supplierDueBefore = currentDue;
        if (supOr.length > 0) {
            const supPurchases = await purchaseCollection
                .find(
                    {
                        $and: [
                            { $or: supOr },
                            { isExchange: { $ne: true } },
                            { purchaseType: { $ne: "exchange" } }
                        ]
                    },
                    { projection: { totalCost: 1, paidAmount: 1, dueAmount: 1, refundAmount: 1, cashRefunded: 1 } }
                )
                .toArray();
            const summed = supPurchases.reduce((sum, pp) => {
                const pCost = roundMoney(Math.max(0, Number(pp.totalCost) || 0));
                const pPaid = roundMoney(Math.max(0, Number(pp.paidAmount) || 0));
                const pRef = roundMoney(Math.max(0, Number(pp.refundAmount) || 0));
                const pCashRef = roundMoney(Math.max(0, Number(pp.cashRefunded) || 0));
                const pComp = roundMoney(Math.max(0, Math.max(0, pCost - pRef) - Math.max(0, pPaid - pCashRef)));
                const pDue = pp.dueAmount !== undefined && pp.dueAmount !== null
                    ? roundMoney(Math.max(0, Number(pp.dueAmount) || 0))
                    : pComp;
                return roundMoney(sum + pDue);
            }, 0);
            if (summed >= currentDue) {
                supplierDueBefore = summed;
            }
        }
        const supplierDueAfter = roundMoney(Math.max(0, supplierDueBefore - amount));

        const voucherDoc = {
            voucherNo,
            type: "due_payment_single",
            supplierId: supObjId || null,
            supplierName: supplierDoc?.name || supName,
            supplierPhone,
            totalAmount: amount,
            paymentMethod,
            paymentDate: paymentDateObj,
            note,
            supplierDueBefore,
            supplierDueAfter,
            paidBy,
            allocations: [
                {
                    purchaseId: purchase._id,
                    invoiceNo: purchase.invoiceNo || "",
                    productName: purchase.productName || "",
                    paymentId,
                    amountPaid: amount,
                    dueBefore: currentDue,
                    dueAfter: newDueAmount
                }
            ],
            createdAt: now,
            updatedAt: now
        };

        const filter = hasExplicitDue
            ? { _id: purchase._id, dueAmount: { $gte: amount - 0.005 } }
            : { _id: purchase._id, $or: [{ dueAmount: { $exists: false } }, { dueAmount: null }] };

        const setPayload = {
            paidAmount: newPaidAmount,
            dueAmount: newDueAmount,
            paymentStatus: newPaymentStatus,
            updatedAt: now,
            ...(!purchase.paymentMethod ? { paymentMethod } : {})
        };

        const updateOp = Array.isArray(purchase.payments)
            ? { $set: setPayload, $push: { payments: paymentEntry } }
            : { $set: { ...setPayload, payments: [paymentEntry] } };

        let updatedPurchase = null;
        const session = getClient().startSession();
        try {
            await session.withTransaction(async () => {
                const updatedResult = await purchaseCollection.findOneAndUpdate(
                    filter,
                    updateOp,
                    { returnDocument: "after", session }
                );
                updatedPurchase = updatedResult && (updatedResult._id ? updatedResult : updatedResult.value);
                if (!updatedPurchase) {
                    const conflictErr = new Error("Due balance changed concurrently. Please refresh and try again.");
                    conflictErr.statusCode = 409;
                    throw conflictErr;
                }
                await supplierPaymentCollection.insertOne(voucherDoc, { session });
            });
        } finally {
            await session.endSession();
        }

        res.send({
            success: true,
            message: newDueAmount === 0
                ? "Purchase due settled in full"
                : `Paid ${amount} successfully`,
            purchase: updatedPurchase,
            payment: paymentEntry,
            voucher: voucherDoc
        });
    } catch (err) {
        if (err.statusCode === 409) {
            return res.status(409).send({ success: false, message: err.message });
        }
        console.error("Error paying purchase due:", err);
        res.status(500).send({ success: false, message: "Failed to record supplier due payment" });
    }
};

module.exports = {
    getPurchases,
    getPurchaseById,
    deletePurchase,
    createPurchase,
    updatePurchase,
    payPurchaseDue
};
