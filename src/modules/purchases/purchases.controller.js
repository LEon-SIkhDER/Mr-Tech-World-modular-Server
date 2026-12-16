const { ObjectId } = require('mongodb');
const { getCollections } = require('../../config/db');
const { generateVariantId, generatePaymentId } = require('../../utils/idGenerators');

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

        // 1. Date range filter on purchaseDate / createdAt
        if (startDate || endDate) {
            if (startDate && endDate) {
                const s = new Date(startDate);
                s.setHours(0, 0, 0, 0);
                const e = new Date(endDate);
                e.setHours(23, 59, 59, 999);
                const sStr = startDate.slice(0, 10);
                const eStr = endDate.slice(0, 10);
                andConditions.push({
                    $or: [
                        { purchaseDate: { $gte: sStr, $lte: eStr } },
                        { purchaseDate: { $gte: s, $lte: e } },
                        { createdAt: { $gte: s, $lte: e } }
                    ]
                });
            } else if (startDate) {
                const s = new Date(startDate);
                s.setHours(0, 0, 0, 0);
                const sStr = startDate.slice(0, 10);
                andConditions.push({
                    $or: [
                        { purchaseDate: { $gte: sStr } },
                        { purchaseDate: { $gte: s } },
                        { createdAt: { $gte: s } }
                    ]
                });
            } else if (endDate) {
                const e = new Date(endDate);
                e.setHours(23, 59, 59, 999);
                const eStr = endDate.slice(0, 10);
                andConditions.push({
                    $or: [
                        { purchaseDate: { $lte: eStr } },
                        { purchaseDate: { $lte: e } },
                        { createdAt: { $lte: e } }
                    ]
                });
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
    const { productCollection, purchaseCollection } = getCollections();

    try {
        const data = req.body;
        data.createdAt = new Date();
        data.updatedAt = new Date();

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
        const supplierName = (rawSup.name || data.supplierName || data.supplier || (supplierType === "customer" ? "Walk-In Customer" : "Wholesale Vendor")).trim();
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

        let totalQty = 0;
        let subtotal = 0;
        let totalImeis = 0;

        for (const v of purchasedVariants) {
            const q = Number(v.quantity) || 0;
            const p = Number(v.purchasePrice) || 0;
            totalQty += q;
            subtotal += q * p;
            if (Array.isArray(v.imeis)) {
                totalImeis += v.imeis.length;
            }
        }

        const shippingCost = Number(data.shippingCost) || 0;
        const extraCost = Number(data.extraCost) || 0;
        const includeShippingInTotal = data.includeShippingInTotal === true;
        const includeExtraInTotal = data.includeExtraInTotal === true;
        const totalCost = data.totalCost !== undefined && data.totalCost !== ''
            ? Number(data.totalCost)
            : subtotal + (includeShippingInTotal ? shippingCost : 0) + (includeExtraInTotal ? extraCost : 0);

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
        const paidAmount = data.paidAmount !== undefined && data.paidAmount !== ''
            ? Math.max(0, Number(data.paidAmount))
            : totalCost;
        const dueAmount = Math.max(0, totalCost - paidAmount);
        const paymentStatus = data.paymentStatus || (dueAmount === 0 ? "paid" : (paidAmount > 0 ? "partial" : "due"));
        const paymentMethod = data.paymentMethod || (purchaseType === "exchange" ? "Trade-In Credit" : "Cash");

        const localPaymentIds = new Set();
        const rawPayments = Array.isArray(data.payments) && data.payments.length > 0
            ? data.payments
            : (paidAmount > 0 ? [
                {
                    amount: paidAmount,
                    method: paymentMethod,
                    date: data.purchaseDate ? new Date(data.purchaseDate) : new Date(),
                    note: data.paymentNote || (purchaseType === "exchange" ? "Trade-in value credited" : "Initial payment")
                }
            ] : []);

        const payments = await Promise.all(
            rawPayments.map(async (p) => {
                const paymentId = p.paymentId || await generatePaymentId(localPaymentIds);
                localPaymentIds.add(paymentId);
                return {
                    paymentId,
                    amount: Number(p.amount) || 0,
                    method: p.method || paymentMethod,
                    date: p.date ? new Date(p.date) : new Date(),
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

        // ⚡ SPEED OPTIMIZATION 1: PARALLEL EXECUTION & SPEED OPTIMIZATION 2: LIGHTWEIGHT PROJECTION
        // Runs insertOne AND findOne at the exact same moment; only fetches lightweight fields!
        const productId = data.productId;
        const productQuery = (productId && ObjectId.isValid(productId) && purchasedVariants.length > 0)
            ? { _id: new ObjectId(productId) }
            : null;

        const [result, product] = await Promise.all([
            purchaseCollection.insertOne(data),
            productQuery ? productCollection.findOne(productQuery, {
                projection: { variants: 1, productType: 1, hasImei: 1 }
            }) : null
        ]);

        // 7. Merge purchased variants and batches into productCollection
        if (product && productQuery) {
            const existingVariants = Array.isArray(product.variants) ? product.variants : [];
            const updatedVariants = [...existingVariants];
            const isSimple = product.productType === "simple" || data.productType === "simple";

            for (const incoming of purchasedVariants) {
                const incomingTitle = (incoming.title || "").trim().toLowerCase();
                const incomingBarcode = (incoming.barcode || "").trim().toLowerCase();
                const incomingQty = Number(incoming.quantity) || 0;
                const incomingPrice = Number(incoming.purchasePrice) || 0;
                const incomingImeis = Array.isArray(incoming.imeis) ? incoming.imeis : [];

                const newBatch = {
                    batchId: new ObjectId().toString(),
                    invoiceNo: data.invoiceNo || (purchaseType === "exchange" ? data.exchangeNo : "") || "",
                    supplierId: supplierId || null,
                    supplierName: supplierName,
                    supplierType: supplierType,
                    purchasePrice: incomingPrice,
                    receivedQuantity: incomingQty,
                    remainingQuantity: incomingQty,
                    imeis: incomingImeis,
                    purchaseDate: data.purchaseDate ? new Date(data.purchaseDate) : new Date(),
                    createdAt: new Date()
                };

                const incomingVariantId = (incoming.variantId || "").trim();
                const matchIndex = updatedVariants.findIndex((v) => {
                    if (isSimple && updatedVariants.length === 1) return true;
                    const vVariantId = (v.variantId || "").trim();
                    if (incomingVariantId && vVariantId && incomingVariantId === vVariantId) return true;
                    const vTitle = (v.title || "").trim().toLowerCase();
                    const vBarcode = (v.barcode || "").trim().toLowerCase();
                    const titleMatch = incomingTitle && vTitle && vTitle === incomingTitle;
                    const barcodeMatch = incomingBarcode && vBarcode && vBarcode === incomingBarcode;
                    return titleMatch || barcodeMatch;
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
                    if (incomingQty > 0) {
                        existingBatches.push(newBatch);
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
                        batches: incomingQty > 0 ? [newBatch] : [],
                        imeis: incomingImeis,
                        createdAt: new Date(),
                        updatedAt: new Date()
                    });
                }
            }

            const hasImeiUpdate = data.hasImei === true ? { hasImei: true } : {};

            await productCollection.updateOne(productQuery, {
                $set: {
                    variants: updatedVariants,
                    ...hasImeiUpdate,
                    updatedAt: new Date()
                }
            });
        }

        res.send(result);
    } catch (err) {
        console.error("Error creating purchase:", err);
        res.status(500).send({ message: "Failed to create purchase" });
    }
};

module.exports = {
    getPurchases,
    getPurchaseById,
    deletePurchase,
    createPurchase
};
