const { ObjectId } = require('mongodb');
const crypto = require('crypto');
const { getCollections } = require('../../config/db');
const { deductBatchCost, getBatchFallbackUnitCost } = require('../../utils/batchCost');
const { findMatchingVariantIndex } = require('../../utils/restockInventory');
const {
    isValidDateOnly,
    getDhakaDateStr,
    resolveDhakaBusinessDate,
    buildDhakaDateRange
} = require('../../utils/dateRange');

const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

function generatePaymentId() {
    const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    let code = '';
    for (let i = 0; i < 5; i++) {
        code += chars[crypto.randomInt(0, chars.length)];
    }
    return `PAY-${code}`;
}

function generateSaleReturnNo() {
    const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    let code = '';
    for (let i = 0; i < 5; i++) {
        code += chars[crypto.randomInt(0, chars.length)];
    }
    return `SRET-${code}`;
}

function normalizeImeiObj(im) {
    if (typeof im === 'string') {
        const imei1 = im.trim();
        return imei1 ? { imei1, imei2: '' } : null;
    }
    if (im && typeof im === 'object') {
        const imei1 = String(im.imei1 || im.imei || '').trim();
        const imei2 = String(im.imei2 || '').trim();
        return imei1 ? { imei1, imei2 } : null;
    }
    return null;
}

function getImeiLowerKey(im) {
    if (typeof im === 'string') return im.trim().toLowerCase();
    if (im && typeof im === 'object') {
        return String(im.imei1 || im.imei || '').trim().toLowerCase();
    }
    return '';
}

async function enrichSalesWithProfit(salesList, productCollection, purchaseCollection) {
    const list = Array.isArray(salesList) ? salesList : [];
    const profitMap = new Map();
    if (list.length === 0) {
        return { profitMap, totalCost: 0, totalProfit: 0 };
    }

    const hasSavedUnitCost = (it) =>
        it && it.costPrice !== undefined && it.costPrice !== null && Number.isFinite(Number(it.costPrice));
    const hasSavedTotalCost = (it) =>
        it && it.totalCost !== undefined && it.totalCost !== null && Number.isFinite(Number(it.totalCost));

    const missingProdIds = [
        ...new Set(
            list
                .flatMap((s) => (Array.isArray(s?.items) ? s.items : []))
                .filter((it) => it && !hasSavedUnitCost(it) && !hasSavedTotalCost(it) && it.productId && ObjectId.isValid(it.productId))
                .map((it) => it.productId.toString())
        )
    ].map((id) => new ObjectId(id));

    const fallbackProductMap = new Map();
    const fallbackExchangeRepairMap = new Map();

    if (missingProdIds.length > 0) {
        const missingProds = await productCollection
            .find(
                { _id: { $in: missingProdIds } },
                { projection: { variants: 1, isExchange: 1, exchangeNo: 1 } }
            )
            .toArray();
        for (const p of missingProds) {
            fallbackProductMap.set(p._id.toString(), p);
        }

        const exNos = [
            ...new Set(
                missingProds
                    .filter((p) => p.isExchange && p.exchangeNo)
                    .map((p) => p.exchangeNo)
            )
        ];
        if (exNos.length > 0) {
            const exPurchases = await purchaseCollection
                .find(
                    { exchangeNo: { $in: exNos } },
                    { projection: { exchangeNo: 1, extraCost: 1 } }
                )
                .toArray();
            for (const ep of exPurchases) {
                if (ep?.exchangeNo) {
                    fallbackExchangeRepairMap.set(ep.exchangeNo, Number(ep.extraCost) || 0);
                }
            }
        }
    }

    const getImeiStr = (im) =>
        typeof im === 'object' && im !== null ? String(im.imei1 || im.imei || '').trim().toLowerCase() : String(im || '').trim().toLowerCase();

    const resolveUnitOrTotalItemCost = (item, useFullSoldQty = false) => {
        const origQty = Math.max(1, Number(item?.quantity) || 1);
        const returnedQty = Math.max(0, Number(item?.returnedQuantity) || 0);
        const effectiveQty = useFullSoldQty ? origQty : Math.max(0, origQty - returnedQty);
        if (effectiveQty === 0) return 0;

        if (hasSavedTotalCost(item)) {
            return effectiveQty === origQty
                ? Math.round(Number(item.totalCost))
                : Math.round((Number(item.totalCost) * effectiveQty) / origQty);
        }
        if (hasSavedUnitCost(item)) {
            return Math.round(Number(item.costPrice) * effectiveQty);
        }

        if (!item?.productId) return 0;
        const prod = fallbackProductMap.get(item.productId.toString());
        if (!prod || !Array.isArray(prod.variants) || prod.variants.length === 0) return 0;

        const sVarId = String(item.variantId || '').trim();
        const sBarcode = String(item.barcode || '').trim().toLowerCase();
        const sTitle = String(item.variantTitle || '').trim().toLowerCase();

        const matchedVariant =
            prod.variants.find((v) => sVarId && String(v.variantId || '').trim() === sVarId) ||
            prod.variants.find((v) => sBarcode && String(v.barcode || '').trim().toLowerCase() === sBarcode) ||
            prod.variants.find((v) => sTitle && String(v.title || '').trim().toLowerCase() === sTitle) ||
            prod.variants[0];

        const batches = Array.isArray(matchedVariant?.batches) ? matchedVariant.batches : [];
        const itemImeis = Array.isArray(item.imeis) ? item.imeis.map(getImeiStr).filter(Boolean) : [];

        let unitCost = 0;
        if (itemImeis.length > 0 && batches.length > 0) {
            const matchedBatch = batches.find(
                (b) => Array.isArray(b.imeis) && b.imeis.some((bi) => itemImeis.includes(getImeiStr(bi)))
            );
            if (matchedBatch && Number(matchedBatch.purchasePrice) > 0) {
                unitCost = getBatchFallbackUnitCost(matchedBatch);
            }
        }
        if (unitCost === 0) {
            const firstPositiveBatch = batches.find((b) => (Number(b.purchasePrice) || 0) > 0);
            unitCost = firstPositiveBatch
                ? getBatchFallbackUnitCost(firstPositiveBatch)
                : Math.round(Number(matchedVariant?.purchasePrice ?? 0) || 0);
        }

        if (prod.isExchange && prod.exchangeNo) {
            unitCost += Math.round(fallbackExchangeRepairMap.get(prod.exchangeNo) || 0);
        }

        return Math.round(unitCost * effectiveQty);
    };

    let totalCost = 0;
    let totalProfit = 0;

    for (const sale of list) {
        const netRevenue = Math.round(
            Math.max(
                0,
                (Number(sale?.totalPayable) || 0) -
                    (Number(sale?.deliveryFee) || 0) -
                    (Number(sale?.refundAmount) || 0)
            )
        );
        const items = Array.isArray(sale?.items) ? sale.items : [];
        const saleReturns = Array.isArray(sale?.returns) ? sale.returns : [];
        const hasNewEngineReturns = saleReturns.some((r) => r && r.newReturnEngine === true);

        let saleCost = 0;
        if (hasNewEngineReturns) {
            const originalSaleCost = Math.round(
                items.reduce((sum, it) => sum + resolveUnitOrTotalItemCost(it, true), 0)
            );
            let costAdjustments = 0;
            for (const ret of saleReturns) {
                if (ret && ret.newReturnEngine === true) {
                    costAdjustments += Math.round((Number(ret.replacementCost) || 0) - (Number(ret.recoveredAssetCost) || 0));
                } else if (ret && ret.restock !== false) {
                    const lItems = Array.isArray(ret.items) ? ret.items : [];
                    for (const li of lItems) {
                        const mIt = items[li.itemIndex] || items.find((x) => String(x.productId) === String(li.productId));
                        const uCost = Number(mIt?.costPrice) || 0;
                        costAdjustments -= Math.round(uCost * (Number(li.quantity) || 0));
                    }
                }
            }
            saleCost = Math.round(Math.max(0, originalSaleCost + costAdjustments));
        } else {
            saleCost = Math.round(items.reduce((sum, it) => sum + resolveUnitOrTotalItemCost(it, false), 0));
        }

        const saleProfit = Math.round(netRevenue - saleCost);

        totalCost = Math.round(totalCost + saleCost);
        totalProfit = Math.round(totalProfit + saleProfit);

        if (sale?._id) {
            profitMap.set(sale._id.toString(), { totalCost: saleCost, grossProfit: saleProfit });
        }
    }

    return { profitMap, totalCost, totalProfit };
}

const getSalesReport = async (req, res) => {
    const { salesCollection, productCollection, purchaseCollection } = getCollections();

    try {
        const {
            search,
            startDate,
            endDate,
            paymentStatus,
            paymentMethod,
            orderStatus,
            returnStatus,
            priceType,
            minAmount,
            maxAmount,
            category,
            page,
            limit,
            sortBy,
            sortOrder
        } = req.query;

        const andConditions = [];
        let hasActiveFilters = false;

        // 1. Date range filter on saleDate (Asia/Dhaka half-open BSON Date range)
        if (startDate || endDate) {
            const dateRange = buildDhakaDateRange(startDate, endDate);
            if (dateRange) {
                hasActiveFilters = true;
                andConditions.push({ saleDate: dateRange });
            }
        }

        // 2. Search query filter
        if (search && search.trim()) {
            hasActiveFilters = true;
            const clean = search.trim();
            const regex = new RegExp(clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
            andConditions.push({
                $or: [
                    { invoiceNo: regex },
                    { "customer.name": regex },
                    { "customer.phone": regex },
                    { "items.name": regex },
                    { "items.brand": regex },
                    { "items.model": regex },
                    { "items.barcode": regex },
                    { "items.imeis.imei1": regex },
                    { "items.imeis.imei2": regex }
                ]
            });
        }

        // 3. Payment Status filter
        if (paymentStatus && paymentStatus !== 'all') {
            hasActiveFilters = true;
            const normalizedPaymentStatus = String(paymentStatus).trim().toLowerCase();
            if (normalizedPaymentStatus === 'due') {
                andConditions.push({
                    $or: [
                        { paymentStatus: { $in: ['due', 'partial'] } },
                        { dueAmount: { $gt: 0 } }
                    ]
                });
            } else {
                andConditions.push({ paymentStatus: normalizedPaymentStatus });
            }
        }

        // 4. Payment Method filter
        if (paymentMethod && paymentMethod !== 'all') {
            hasActiveFilters = true;
            const trimmedPayMethod = String(paymentMethod).trim();
            const escapedPayMethod = trimmedPayMethod.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const exactMethodRegex = new RegExp(`^${escapedPayMethod}$`, 'i');
            if (trimmedPayMethod.toLowerCase() === 'exchange') {
                andConditions.push({ paymentMethod: exactMethodRegex });
            } else {
                andConditions.push({
                    $or: [
                        { paymentMethod: exactMethodRegex },
                        { "payments.method": exactMethodRegex }
                    ]
                });
            }
        }

        // 5. Order Status filter
        if (orderStatus && orderStatus !== 'all') {
            hasActiveFilters = true;
            andConditions.push({ orderStatus: orderStatus.toLowerCase() });
        }

        // 6. Return Status filter
        if (returnStatus && returnStatus !== 'all') {
            hasActiveFilters = true;
            andConditions.push({ returnStatus: returnStatus.toLowerCase() });
        }

        // 7. Amount Range (totalPayable)
        if (minAmount !== undefined && minAmount !== '' && !isNaN(Number(minAmount))) {
            hasActiveFilters = true;
            andConditions.push({ totalPayable: { $gte: Number(minAmount) } });
        }
        if (maxAmount !== undefined && maxAmount !== '' && !isNaN(Number(maxAmount))) {
            hasActiveFilters = true;
            andConditions.push({ totalPayable: { $lte: Number(maxAmount) } });
        }

        // 8. Category filter
        if (category && category !== 'all') {
            hasActiveFilters = true;
            andConditions.push({ "items.category": category });
        }

        // 9. Price Type filter (mrp vs retailPrice)
        if (priceType && priceType !== 'all') {
            hasActiveFilters = true;
            andConditions.push({
                $or: [
                    { priceType: priceType },
                    { "items.priceType": priceType }
                ]
            });
        }

        const matchQuery = andConditions.length > 0 ? { $and: andConditions } : {};

        // Pagination & Sorting setup
        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.max(1, Math.min(200, parseInt(limit, 10) || 10));
        const skipNum = (pageNum - 1) * limitNum;

        const allowedSortFields = ['createdAt', 'saleDate', 'totalPayable', 'paidAmount', 'netCollection', 'dueAmount', 'totalCartItems'];
        const sortField = (sortBy === 'createdAt' || sortBy === 'saleDate')
            ? 'saleDate'
            : (allowedSortFields.includes(sortBy) ? sortBy : 'saleDate');
        const sortDirection = sortOrder === 'asc' ? 1 : -1;

        const netCollectionStages = [
            {
                $addFields: {
                    grossCashCollected: {
                        $cond: [
                            { $eq: ["$orderStatus", "cancelled"] },
                            0,
                            {
                                $cond: [
                                    { $gt: [{ $size: { $ifNull: ["$payments", []] } }, 0] },
                                    {
                                        $reduce: {
                                            input: "$payments",
                                            initialValue: 0,
                                            in: {
                                                $add: [
                                                    "$$value",
                                                    {
                                                        $cond: [
                                                            { $ne: ["$$this.method", "Exchange"] },
                                                            { $ifNull: ["$$this.amount", 0] },
                                                            0
                                                        ]
                                                    }
                                                ]
                                            }
                                        }
                                    },
                                    {
                                        $cond: [
                                            { $ne: [{ $ifNull: ["$paymentMethod", "Cash"] }, "Exchange"] },
                                            { $ifNull: ["$paidAmount", 0] },
                                            { $ifNull: ["$cashPaid", 0] }
                                        ]
                                    }
                                ]
                            }
                        ]
                    },
                    effectiveCashRefunded: {
                        $ifNull: ["$cashRefunded", { $ifNull: ["$refundAmount", 0] }]
                    }
                }
            },
            {
                $addFields: {
                    netCollection: {
                        $round: [{ $subtract: ["$grossCashCollected", "$effectiveCashRefunded"] }, 2]
                    }
                }
            }
        ];

        // High-performance aggregation pipeline with $facet
        const pipeline = [
            { $match: matchQuery },
            ...netCollectionStages,
            {
                $facet: {
                    summary: [
                        {
                            $group: {
                                _id: null,
                                totalRevenue: { $sum: { $ifNull: ["$totalPayable", 0] } },
                                totalCollection: { $sum: { $ifNull: ["$netCollection", 0] } },
                                grossCollection: { $sum: { $ifNull: ["$grossCashCollected", 0] } },
                                totalDue: { $sum: { $ifNull: ["$dueAmount", 0] } },
                                totalRefundAmount: { $sum: { $ifNull: ["$effectiveCashRefunded", 0] } },
                                totalReturnCredit: { $sum: { $ifNull: ["$refundAmount", 0] } },
                                totalSubtotal: { $sum: { $ifNull: ["$subtotal", 0] } },
                                totalDiscount: { $sum: { $ifNull: ["$discountAmount", 0] } },
                                totalDeliveryFee: { $sum: { $ifNull: ["$deliveryFee", 0] } },
                                totalItemsSold: { $sum: { $ifNull: ["$totalCartItems", 0] } },
                                totalOrders: { $sum: 1 }
                            }
                        }
                    ],
                    sales: [
                        { $sort: { [sortField]: sortDirection } },
                        { $skip: skipNum },
                        { $limit: limitNum }
                    ],
                    profitRows: [
                        {
                            $project: {
                                _id: 1,
                                totalPayable: { $ifNull: ["$totalPayable", 0] },
                                deliveryFee: { $ifNull: ["$deliveryFee", 0] },
                                refundAmount: { $ifNull: ["$refundAmount", 0] },
                                cashRefunded: { $ifNull: ["$cashRefunded", 0] },
                                totalCost: 1,
                                grossProfit: 1,
                                items: { $ifNull: ["$items", []] },
                                returns: { $ifNull: ["$returns", []] }
                            }
                        }
                    ]
                }
            }
        ];

        // Overall lifetime summary (unfiltered stats) for baseline/comparison
        const overallPipeline = [
            ...netCollectionStages,
            {
                $group: {
                    _id: null,
                    totalRevenue: { $sum: { $ifNull: ["$totalPayable", 0] } },
                    totalCollection: { $sum: { $ifNull: ["$netCollection", 0] } },
                    grossCollection: { $sum: { $ifNull: ["$grossCashCollected", 0] } },
                    totalDue: { $sum: { $ifNull: ["$dueAmount", 0] } },
                    totalRefundAmount: { $sum: { $ifNull: ["$effectiveCashRefunded", 0] } },
                    totalReturnCredit: { $sum: { $ifNull: ["$refundAmount", 0] } },
                    totalSubtotal: { $sum: { $ifNull: ["$subtotal", 0] } },
                    totalDiscount: { $sum: { $ifNull: ["$discountAmount", 0] } },
                    totalDeliveryFee: { $sum: { $ifNull: ["$deliveryFee", 0] } },
                    totalItemsSold: { $sum: { $ifNull: ["$totalCartItems", 0] } },
                    totalOrders: { $sum: 1 }
                }
            }
        ];

        const [facetResult, overallResult, overallProfitRows] = await Promise.all([
            salesCollection.aggregate(pipeline).toArray(),
            salesCollection.aggregate(overallPipeline).toArray(),
            hasActiveFilters
                ? salesCollection
                    .find(
                        {},
                        {
                            projection: {
                                _id: 1,
                                totalPayable: 1,
                                deliveryFee: 1,
                                refundAmount: 1,
                                cashRefunded: 1,
                                totalCost: 1,
                                grossProfit: 1,
                                items: 1,
                                returns: 1
                            }
                        }
                    )
                    .toArray()
                : Promise.resolve(null)
        ]);

        const facetData = facetResult[0] || { summary: [], sales: [], profitRows: [] };
        const defaultSummary = {
            totalRevenue: 0,
            totalCollection: 0,
            totalDue: 0,
            totalRefundAmount: 0,
            totalReturnCredit: 0,
            totalSubtotal: 0,
            totalDiscount: 0,
            totalDeliveryFee: 0,
            totalItemsSold: 0,
            totalOrders: 0,
            totalCost: 0,
            totalProfit: 0,
            profitMargin: 0
        };

        const filteredProfitRows = facetData.profitRows || [];
        const [filteredProfitTotals, overallProfitTotals] = await Promise.all([
            enrichSalesWithProfit(filteredProfitRows, productCollection, purchaseCollection),
            hasActiveFilters
                ? enrichSalesWithProfit(overallProfitRows || [], productCollection, purchaseCollection)
                : Promise.resolve(null)
        ]);

        const rawFilteredStats = facetData.summary[0] || defaultSummary;
        const filteredStats = {
            ...rawFilteredStats,
            totalCost: filteredProfitTotals.totalCost,
            totalProfit: filteredProfitTotals.totalProfit,
            profitMargin:
                rawFilteredStats.totalRevenue > 0
                    ? Math.round((filteredProfitTotals.totalProfit / rawFilteredStats.totalRevenue) * 1000) / 10
                    : 0
        };

        const rawOverallStats = overallResult[0] || defaultSummary;
        const resolvedOverallTotals = hasActiveFilters ? overallProfitTotals : filteredProfitTotals;
        const overallStats = {
            ...rawOverallStats,
            totalCost: resolvedOverallTotals.totalCost,
            totalProfit: resolvedOverallTotals.totalProfit,
            profitMargin:
                rawOverallStats.totalRevenue > 0
                    ? Math.round((resolvedOverallTotals.totalProfit / rawOverallStats.totalRevenue) * 1000) / 10
                    : 0
        };

        const enrichedSales = (facetData.sales || []).map((sale) => {
            const pInfo = sale?._id ? filteredProfitTotals.profitMap.get(sale._id.toString()) : null;
            return pInfo ? { ...sale, totalCost: pInfo.totalCost, grossProfit: pInfo.grossProfit } : sale;
        });

        const totalOrdersCount = filteredStats.totalOrders;
        const totalPages = Math.ceil(totalOrdersCount / limitNum) || 1;

        res.send({
            success: true,
            sales: enrichedSales,
            filteredStats,
            overallStats,
            pagination: {
                totalCount: totalOrdersCount,
                totalPages,
                currentPage: pageNum,
                limit: limitNum,
                hasNextPage: pageNum < totalPages,
                hasPrevPage: pageNum > 1
            },
            isFiltered: hasActiveFilters
        });
    } catch (err) {
        console.error("Error generating sales report:", err);
        res.status(500).send({ message: "Failed to generate sales report" });
    }
};

const getSaleById = async (req, res) => {
    const { salesCollection, productCollection, purchaseCollection, returnCollection } = getCollections();

    try {
        const { id } = req.params;
        let query;
        if (ObjectId.isValid(id)) {
            query = { $or: [{ _id: new ObjectId(id) }, { invoiceNo: id }] };
        } else {
            query = { invoiceNo: id };
        }
        const sale = await salesCollection.findOne(query);
        if (!sale) {
            return res.status(404).send({ message: "Sale record not found" });
        }

        const items = Array.isArray(sale.items) ? sale.items : [];
        const uniqueProductIds = [
            ...new Set(
                items
                    .map((it) => it?.productId)
                    .filter((pid) => pid && ObjectId.isValid(pid))
                    .map((pid) => pid.toString())
            )
        ].map((pid) => new ObjectId(pid));

        const customerPhone = typeof sale.customer?.phone === 'string' ? sale.customer.phone.trim() : '';

        const linkedExchangePromise = (sale.isExchange && (sale.exchangeId || sale.exchangeNo))
            ? purchaseCollection.findOne(
                {
                    isExchange: true,
                    ...(sale.exchangeId && ObjectId.isValid(sale.exchangeId)
                        ? { _id: new ObjectId(sale.exchangeId) }
                        : { exchangeNo: sale.exchangeNo })
                },
                {
                    projection: {
                        _id: 1,
                        exchangeNo: 1,
                        productName: 1,
                        paymentStatus: 1,
                        dueAmount: 1,
                        'exchangeDetails.optionType': 1,
                        'exchangeDetails.deviceStatus': 1
                    }
                }
            )
            : Promise.resolve(null);

        const customerSummaryPromise = customerPhone
            ? salesCollection.aggregate([
                { $match: { "customer.phone": customerPhone } },
                {
                    $group: {
                        _id: null,
                        totalOrders: { $sum: 1 },
                        totalSpent: { $sum: { $ifNull: ["$totalPayable", 0] } },
                        totalDue: { $sum: { $ifNull: ["$dueAmount", 0] } }
                    }
                }
            ]).toArray()
            : Promise.resolve([]);

        const productsPromise = uniqueProductIds.length > 0
            ? productCollection
                .find(
                    { _id: { $in: uniqueProductIds } },
                    {
                        projection: {
                            name: 1,
                            brand: 1,
                            model: 1,
                            category: 1,
                            images: 1,
                            image: 1,
                            variants: 1,
                            quantity: 1,
                            status: 1,
                            isExchange: 1,
                            exchangeNo: 1
                        }
                    }
                )
                .toArray()
            : Promise.resolve([]);

        const [{ totalCost, totalProfit }, fetchedProducts, linkedExchangeDoc, customerAgg, liveReturnRecords] = await Promise.all([
            enrichSalesWithProfit([sale], productCollection, purchaseCollection),
            productsPromise,
            linkedExchangePromise,
            customerSummaryPromise,
            returnCollection
                ? returnCollection.find({ saleIdStr: sale._id.toString() }).sort({ createdAt: -1 }).toArray()
                : Promise.resolve([])
        ]);

        const productMap = new Map(fetchedProducts.map((p) => [p._id.toString(), p]));

        // Fetch exchange repair costs if any sold item came from an exchange product lacking saved cost
        const exNos = [
            ...new Set(
                fetchedProducts
                    .filter((p) => p.isExchange && p.exchangeNo)
                    .map((p) => p.exchangeNo)
            )
        ];
        const exchangeRepairMap = new Map();
        if (exNos.length > 0) {
            const exPurchases = await purchaseCollection
                .find({ exchangeNo: { $in: exNos } }, { projection: { exchangeNo: 1, extraCost: 1 } })
                .toArray();
            for (const ep of exPurchases) {
                if (ep?.exchangeNo) {
                    exchangeRepairMap.set(ep.exchangeNo, Number(ep.extraCost) || 0);
                }
            }
        }

        const getImeiStr = (im) =>
            typeof im === 'object' && im !== null
                ? String(im.imei1 || im.imei || '').trim().toLowerCase()
                : String(im || '').trim().toLowerCase();

        const extractImage = (item, prod, matchedVariant) => {
            if (typeof item?.image === 'string' && item.image.trim()) return item.image.trim();
            if (Array.isArray(prod?.images) && prod.images.length > 0) {
                const first = prod.images[0];
                const url = typeof first === 'string' ? first : first?.url;
                if (url && typeof url === 'string' && url.trim()) return url.trim();
            }
            if (typeof matchedVariant?.image === 'string' && matchedVariant.image.trim()) return matchedVariant.image.trim();
            if (typeof prod?.image === 'string' && prod.image.trim()) return prod.image.trim();
            return '';
        };

        const netRevenue = Math.round(
            Math.max(
                0,
                (Number(sale.totalPayable) || 0) -
                    (Number(sale.deliveryFee) || 0) -
                    (Number(sale.refundAmount) || 0)
            )
        );
        const rawLineTotals = items.map(
            (it) => Number(it?.total ?? ((Number(it?.unitPrice) || 0) * (Number(it?.quantity) || 1))) || 0
        );
        let remainingNetRev = netRevenue;
        let remainingGrossSum = rawLineTotals.reduce((sum, v) => sum + v, 0);

        const enrichedItems = items.map((item, itemIdx) => {
            const prod = item?.productId ? productMap.get(item.productId.toString()) : null;
            const variants = Array.isArray(prod?.variants) ? prod.variants : [];
            const sVarId = String(item?.variantId || '').trim();
            const sBarcode = String(item?.barcode || '').trim().toLowerCase();
            const sTitle = String(item?.variantTitle || '').trim().toLowerCase();
            const matchedVariant =
                variants.find((v) => sVarId && String(v.variantId || '').trim() === sVarId) ||
                variants.find((v) => sBarcode && String(v.barcode || '').trim().toLowerCase() === sBarcode) ||
                variants.find((v) => sTitle && String(v.title || '').trim().toLowerCase() === sTitle) ||
                variants[0] ||
                null;

            const origQty = Math.max(1, Number(item?.quantity) || 1);
            const returnedQty = Math.max(0, Number(item?.returnedQuantity) || 0);
            const effectiveQty = Math.max(0, origQty - returnedQty);

            let resolvedTotalCost = 0;
            if (effectiveQty > 0) {
                if (item?.totalCost !== undefined && item?.totalCost !== null && Number.isFinite(Number(item.totalCost))) {
                    resolvedTotalCost = effectiveQty === origQty
                        ? Math.round(Number(item.totalCost))
                        : Math.round((Number(item.totalCost) * effectiveQty) / origQty);
                } else if (item?.costPrice !== undefined && item?.costPrice !== null && Number.isFinite(Number(item.costPrice))) {
                    resolvedTotalCost = Math.round(Number(item.costPrice) * effectiveQty);
                } else if (matchedVariant) {
                    const batches = Array.isArray(matchedVariant.batches) ? matchedVariant.batches : [];
                    const itemImeis = Array.isArray(item?.imeis) ? item.imeis.map(getImeiStr).filter(Boolean) : [];
                    let fallbackUnit = 0;
                    if (itemImeis.length > 0 && batches.length > 0) {
                        const matchedBatch = batches.find(
                            (b) => Array.isArray(b.imeis) && b.imeis.some((bi) => itemImeis.includes(getImeiStr(bi)))
                        );
                        if (matchedBatch && Number(matchedBatch.purchasePrice) > 0) {
                            fallbackUnit = getBatchFallbackUnitCost(matchedBatch);
                        }
                    }
                    if (fallbackUnit === 0) {
                        const firstPositiveBatch = batches.find((b) => (Number(b.purchasePrice) || 0) > 0);
                        fallbackUnit = firstPositiveBatch
                            ? getBatchFallbackUnitCost(firstPositiveBatch)
                            : Math.round(Number(matchedVariant.purchasePrice ?? 0) || 0);
                    }
                    if (prod?.isExchange && prod?.exchangeNo) {
                        fallbackUnit += Math.round(exchangeRepairMap.get(prod.exchangeNo) || 0);
                    }
                    resolvedTotalCost = Math.round(fallbackUnit * effectiveQty);
                }
            }

            const resolvedUnitCost = effectiveQty > 0
                ? Math.round(resolvedTotalCost / effectiveQty)
                : Math.round(Number(item?.costPrice) || 0);

            const resolvedBaseUnitCost = item?.baseCostPrice !== undefined && item?.baseCostPrice !== null && Number.isFinite(Number(item.baseCostPrice))
                ? Math.round(Number(item.baseCostPrice))
                : undefined;
            const resolvedTotalExtraCost = item?.totalExtraCost !== undefined && item?.totalExtraCost !== null && Number.isFinite(Number(item.totalExtraCost))
                ? (effectiveQty === origQty
                    ? Math.round(Number(item.totalExtraCost))
                    : Math.round((Number(item.totalExtraCost) * effectiveQty) / origQty))
                : undefined;
            const resolvedExtraUnitCost = item?.extraUnitCost !== undefined && item?.extraUnitCost !== null && Number.isFinite(Number(item.extraUnitCost))
                ? Math.round(Number(item.extraUnitCost))
                : (resolvedTotalExtraCost !== undefined && effectiveQty > 0
                    ? Math.round(resolvedTotalExtraCost / effectiveQty)
                    : undefined);

            const rawLineTotal = rawLineTotals[itemIdx] || 0;
            let lineNetRevenue;
            if (remainingGrossSum > 0) {
                lineNetRevenue = itemIdx === items.length - 1 || rawLineTotal >= remainingGrossSum
                    ? remainingNetRev
                    : Math.round((remainingNetRev * rawLineTotal) / remainingGrossSum);
                remainingNetRev = Math.max(0, remainingNetRev - lineNetRevenue);
                remainingGrossSum = Math.max(0, remainingGrossSum - rawLineTotal);
            } else {
                lineNetRevenue = Math.round(rawLineTotal);
            }
            const lineProfit = Math.round(lineNetRevenue - resolvedTotalCost);

            return {
                ...item,
                resolvedUnitCost,
                resolvedTotalCost,
                ...(resolvedBaseUnitCost !== undefined ? { resolvedBaseUnitCost } : {}),
                ...(resolvedExtraUnitCost !== undefined ? { resolvedExtraUnitCost } : {}),
                ...(resolvedTotalExtraCost !== undefined ? { resolvedTotalExtraCost } : {}),
                lineNetRevenue,
                lineProfit,
                resolvedImage: extractImage(item, prod, matchedVariant),
                category: item?.category || prod?.category || '',
                productStatus: prod?.status || null,
                currentStock: prod && prod.quantity !== undefined && prod.quantity !== null ? Number(prod.quantity) : null
            };
        });

        const profitMargin = netRevenue > 0 ? Math.round((totalProfit / netRevenue) * 1000) / 10 : 0;

        const custRow = customerAgg[0];
        const customerSummary = custRow
            ? {
                totalOrders: Number(custRow.totalOrders) || 0,
                totalSpent: round2(custRow.totalSpent),
                totalDue: round2(custRow.totalDue)
            }
            : null;

        const linkedExchange = linkedExchangeDoc
            ? {
                _id: linkedExchangeDoc._id,
                exchangeNo: linkedExchangeDoc.exchangeNo || null,
                productName: linkedExchangeDoc.productName || '',
                paymentStatus: linkedExchangeDoc.paymentStatus || null,
                dueAmount: Number(linkedExchangeDoc.dueAmount) || 0,
                optionType: linkedExchangeDoc.exchangeDetails?.optionType || null,
                deviceStatus: linkedExchangeDoc.exchangeDetails?.deviceStatus || null
            }
            : null;

        res.send({
            ...sale,
            items: enrichedItems,
            totalCost,
            grossProfit: totalProfit,
            profitMargin,
            customerSummary,
            linkedExchange,
            returnRecords: liveReturnRecords
        });
    } catch (err) {
        console.error("Error fetching sale details:", err);
        res.status(500).send({ message: "Failed to fetch sale details" });
    }
};

const getAllSales = async (req, res) => {
    const { salesCollection } = getCollections();

    try {
        const result = await salesCollection.find().sort({ createdAt: -1 }).toArray();
        res.send(result);
    } catch (err) {
        console.error("Error fetching sales:", err);
        res.status(500).send({ message: "Failed to fetch sales" });
    }
};

const createSale = async (req, res) => {
    const { productCollection, salesCollection, purchaseCollection } = getCollections();

    try {
        const saleData = req.body;
        if (!saleData || !Array.isArray(saleData.items) || saleData.items.length === 0) {
            return res.status(400).send({ message: "Sale must include at least one item." });
        }

        // 1. Generate unique invoice number: "IN-" prefix + 5 crypto characters (e.g. IN-EUCUC)
        function generateInvoiceNo() {
            const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
            let randomCode = '';
            for (let i = 0; i < 5; i++) {
                randomCode += chars[crypto.randomInt(0, chars.length)];
            }
            return `IN-${randomCode}`;
        }

        function generatePaymentId() {
            const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
            let code = '';
            for (let i = 0; i < 5; i++) {
                code += chars[crypto.randomInt(0, chars.length)];
            }
            return `PAY-${code}`;
        }

        // Ensure priceType is set consistently for whole invoice and all items
        const invoicePriceType = saleData.priceType || 'mrp';
        saleData.priceType = invoicePriceType;
        if (Array.isArray(saleData.items)) {
            saleData.items = saleData.items.map(item => ({
                ...item,
                priceType: invoicePriceType,
                returnedQuantity: Number(item.returnedQuantity) || 0,
                returnedImeis: Array.isArray(item.returnedImeis) ? item.returnedImeis : [],
                returnStatus: item.returnStatus || 'none'
            }));
        }

        // Preserve invoiceNo if already generated (e.g. from exchange flow)
        const now = new Date();
        saleData.invoiceNo = saleData.invoiceNo || generateInvoiceNo();
        saleData.createdAt = now;
        saleData.updatedAt = now;
        saleData.saleDate = resolveDhakaBusinessDate(saleData.saleDate, now);

        // 🌟 Exchange Normalization
        const isExchange = Boolean(saleData.isExchange || saleData.saleType === "exchange");
        saleData.isExchange = isExchange;
        saleData.saleType = isExchange ? "exchange" : (saleData.saleType || "standard");
        saleData.exchangeNo = saleData.exchangeNo || null;
        saleData.exchangeId = saleData.exchangeId && ObjectId.isValid(saleData.exchangeId) ? new ObjectId(saleData.exchangeId) : null;
        saleData.exchangeCredit = Number(saleData.exchangeCredit) || 0;
        saleData.cashPaid = Number(saleData.cashPaid) || 0;
        saleData.shopPayout = Number(saleData.shopPayout) || 0;
        saleData.exchangeDevice = saleData.exchangeDevice || null;

        // 🌟 Multi-Payment & Due Normalization
        const totalPayable = Number(saleData.totalPayable) || 0;
        const paidAmount = saleData.paidAmount !== undefined ? Number(saleData.paidAmount) : totalPayable;
        const dueAmount = Math.max(0, totalPayable - paidAmount);
        saleData.paidAmount = paidAmount;
        saleData.dueAmount = dueAmount;
        saleData.paymentStatus = dueAmount === 0 ? "paid" : (paidAmount > 0 ? "partial" : "due");

        // Initialize payments array if not provided
        if (!Array.isArray(saleData.payments) || saleData.payments.length === 0) {
            if (isExchange && saleData.exchangeCredit > 0) {
                saleData.payments = [
                    {
                        paymentId: generatePaymentId(),
                        method: "Exchange",
                        amount: saleData.exchangeCredit,
                        date: saleData.saleDate,
                        note: `Exchange credit from ${saleData.exchangeDevice?.productName || 'old device'}`
                    },
                    ...(saleData.cashPaid > 0 ? [{
                        paymentId: generatePaymentId(),
                        method: saleData.paymentMethod || "Cash",
                        amount: saleData.cashPaid,
                        date: saleData.saleDate,
                        note: "Initial pay-in cash"
                    }] : [])
                ];
            } else if (paidAmount > 0) {
                saleData.payments = [
                    {
                        paymentId: generatePaymentId(),
                        method: saleData.paymentMethod || "Cash",
                        amount: paidAmount,
                        date: saleData.saleDate,
                        note: "Payment upon sale"
                    }
                ];
            } else {
                saleData.payments = [];
            }
        }

        // 🌟 Return Lifecycle Defaults
        saleData.orderStatus = saleData.orderStatus || "completed";
        saleData.returnStatus = saleData.returnStatus || "none";
        saleData.refundAmount = Number(saleData.refundAmount) || 0;
        saleData.cashRefunded = Number(saleData.cashRefunded) || 0;
        saleData.returns = Array.isArray(saleData.returns) ? saleData.returns : [];

        // Helper to normalize and extract IMEI strings for comparison
        function extractImeiStrings(imeiArray) {
            if (!Array.isArray(imeiArray)) return [];
            const list = [];
            for (const item of imeiArray) {
                if (typeof item === 'object' && item !== null) {
                    if (item.imei1) list.push(String(item.imei1).trim().toLowerCase());
                    if (item.imei2) list.push(String(item.imei2).trim().toLowerCase());
                    if (item.imei) list.push(String(item.imei).trim().toLowerCase());
                } else if (typeof item === 'string' && item.trim()) {
                    list.push(item.trim().toLowerCase());
                }
            }
            return list;
        }

        // 2. Deduct inventory (variant quantity, FIFO batches, and IMEIs) via high-performance Batch & bulkWrite
        const uniqueProductIds = [
            ...new Set(
                saleData.items
                    .map((item) => item.productId)
                    .filter((id) => id && ObjectId.isValid(id))
            )
        ].map((id) => new ObjectId(id));

        if (uniqueProductIds.length > 0) {
            const fetchedProducts = await productCollection
                .find(
                    { _id: { $in: uniqueProductIds } },
                    { projection: { variants: 1, hasImei: 1, status: 1, name: 1, isExchange: 1, exchangeNo: 1 } }
                )
                .toArray();

            const productMap = new Map(fetchedProducts.map((p) => [p._id.toString(), p]));

            const exchangeNos = [
                ...new Set(
                    fetchedProducts
                        .filter((p) => p.isExchange && p.exchangeNo)
                        .map((p) => p.exchangeNo)
                )
            ];
            const exchangeRepairCostMap = new Map();
            if (exchangeNos.length > 0) {
                const exchangePurchases = await purchaseCollection
                    .find(
                        { exchangeNo: { $in: exchangeNos } },
                        { projection: { exchangeNo: 1, extraCost: 1 } }
                    )
                    .toArray();
                for (const ep of exchangePurchases) {
                    if (ep?.exchangeNo) {
                        exchangeRepairCostMap.set(ep.exchangeNo, Number(ep.extraCost) || 0);
                    }
                }
            }

            for (const item of saleData.items) {
                if (!item.productId) continue;
                const prod = productMap.get(item.productId.toString());
                if (prod && prod.status && prod.status !== "active") {
                    return res.status(400).send({
                        message: `Cannot complete sale: "${prod.name || 'Product'}" is inactive.`
                    });
                }
            }

            for (const soldItem of saleData.items) {
                if (!soldItem.productId) continue;
                const product = productMap.get(soldItem.productId.toString());
                if (!product || !Array.isArray(product.variants) || product.variants.length === 0) continue;

                const soldQty = Math.max(1, Number(soldItem.quantity) || 1);
                const soldImeiSet = new Set(extractImeiStrings(soldItem.imeis));
                let deductedQty = 0;
                let deductedBaseCost = 0;
                let deductedExtraCost = 0;
                let fallbackBaseUnitCost = 0;
                let fallbackEffectiveUnitCost = 0;
                let matchedBatchSupplierId = null;
                let matchedBatchSupplierName = '';
                let matchedBatchInvoiceNo = '';
                let matchedBatchWarranty = null;

                product.variants = product.variants.map((variant) => {
                    const soldVariantId = String(soldItem.variantId || '').trim();
                    const variantId = String(variant.variantId || '').trim();
                    const soldBarcode = String(soldItem.barcode || '').trim().toLowerCase();
                    const soldTitle = String(soldItem.variantTitle || '').trim().toLowerCase();
                    const variantBarcode = String(variant.barcode || '').trim().toLowerCase();
                    const variantTitle = String(variant.title || '').trim().toLowerCase();

                    const isMatch = (soldVariantId && variantId && variantId === soldVariantId) ||
                        (soldBarcode && variantBarcode && variantBarcode === soldBarcode) ||
                        (soldTitle && variantTitle && variantTitle === soldTitle) ||
                        (product.variants.length === 1);

                    if (!isMatch) return variant;

                    const firstPositiveBatch = (variant.batches || []).find((b) => (Number(b.purchasePrice) || 0) > 0);
                    fallbackBaseUnitCost = Math.round(Number(firstPositiveBatch?.purchasePrice ?? variant.purchasePrice ?? 0) || 0);
                    fallbackEffectiveUnitCost = firstPositiveBatch
                        ? getBatchFallbackUnitCost(firstPositiveBatch)
                        : fallbackBaseUnitCost;

                    // A. Deduct total quantity
                    const newQuantity = Math.max(0, (Number(variant.quantity) || 0) - soldQty);

                    // B. Deduct from batches (Pass 1: exact IMEI-matched batches, Pass 2: FIFO for remaining)
                    const filterBatchImeis = (batchImeis) =>
                        Array.isArray(batchImeis) && soldImeiSet.size > 0
                            ? batchImeis.filter((bi) => {
                                  const im1 = typeof bi === 'object' ? (bi.imei1 || '') : String(bi || '');
                                  const im2 = typeof bi === 'object' ? (bi.imei2 || '') : '';
                                  return (!im1 || !soldImeiSet.has(im1.trim().toLowerCase())) &&
                                      (!im2 || !soldImeiSet.has(im2.trim().toLowerCase()));
                              })
                            : batchImeis;

                    let qtyToDeduct = soldQty;
                    const workingBatches = (variant.batches || []).map((b) => ({ ...b }));

                    // Pass 1: IMEI-exact batch deduction
                    if (soldImeiSet.size > 0) {
                        for (let bIdx = 0; bIdx < workingBatches.length; bIdx++) {
                            if (qtyToDeduct <= 0) break;
                            const batch = workingBatches[bIdx];
                            const available = Number(batch.remainingQuantity) || 0;
                            if (available <= 0 || !Array.isArray(batch.imeis) || batch.imeis.length === 0) continue;

                            const matchedCount = batch.imeis.reduce((cnt, bi) => {
                                const im1 = typeof bi === 'object' ? (bi.imei1 || '') : String(bi || '');
                                const im2 = typeof bi === 'object' ? (bi.imei2 || '') : '';
                                const hit = (im1 && soldImeiSet.has(im1.trim().toLowerCase())) ||
                                    (im2 && soldImeiSet.has(im2.trim().toLowerCase()));
                                return cnt + (hit ? 1 : 0);
                            }, 0);

                            if (matchedCount <= 0) continue;

                            const step = deductBatchCost(batch, Math.min(matchedCount, qtyToDeduct));
                            if (step.deducted > 0 && !matchedBatchSupplierName && batch.supplierType !== 'return') {
                                matchedBatchSupplierId = batch.supplierId || null;
                                matchedBatchSupplierName = batch.supplierName || '';
                                matchedBatchInvoiceNo = batch.invoiceNo || '';
                            }
                            if (step.deducted > 0 && matchedBatchWarranty === null && batch.warranty !== undefined && batch.warranty !== null) {
                                matchedBatchWarranty = Math.max(0, Math.round(Number(batch.warranty) || 0));
                            }
                            qtyToDeduct -= step.deducted;
                            deductedQty += step.deducted;
                            deductedBaseCost += step.baseCost;
                            deductedExtraCost += step.extraCost;

                            workingBatches[bIdx] = {
                                ...batch,
                                remainingQuantity: step.nextRemainingQuantity,
                                ...(batch.remainingExtraCost !== undefined || batch.allocatedExtraCost !== undefined
                                    ? { remainingExtraCost: step.nextRemainingExtraCost }
                                    : {}),
                                imeis: filterBatchImeis(batch.imeis)
                            };
                        }
                    }

                    // Pass 2: FIFO deduction for remaining qty
                    for (let bIdx = 0; bIdx < workingBatches.length; bIdx++) {
                        const batch = workingBatches[bIdx];
                        if (qtyToDeduct > 0) {
                            const available = Number(batch.remainingQuantity) || 0;
                            if (available > 0) {
                                const step = deductBatchCost(batch, qtyToDeduct);
                                if (step.deducted > 0 && !matchedBatchSupplierName && batch.supplierType !== 'return') {
                                    matchedBatchSupplierId = batch.supplierId || null;
                                    matchedBatchSupplierName = batch.supplierName || '';
                                    matchedBatchInvoiceNo = batch.invoiceNo || '';
                                }
                                if (step.deducted > 0 && matchedBatchWarranty === null && batch.warranty !== undefined && batch.warranty !== null) {
                                    matchedBatchWarranty = Math.max(0, Math.round(Number(batch.warranty) || 0));
                                }
                                qtyToDeduct -= step.deducted;
                                deductedQty += step.deducted;
                                deductedBaseCost += step.baseCost;
                                deductedExtraCost += step.extraCost;

                                workingBatches[bIdx] = {
                                    ...batch,
                                    remainingQuantity: step.nextRemainingQuantity,
                                    ...(batch.remainingExtraCost !== undefined || batch.allocatedExtraCost !== undefined
                                        ? { remainingExtraCost: step.nextRemainingExtraCost }
                                        : {}),
                                    ...(batch.imeis !== undefined ? { imeis: filterBatchImeis(batch.imeis) } : {})
                                };
                                continue;
                            }
                        }
                        if (soldImeiSet.size > 0 && Array.isArray(batch.imeis)) {
                            workingBatches[bIdx] = {
                                ...batch,
                                imeis: filterBatchImeis(batch.imeis)
                            };
                        }
                    }

                    const updatedBatches = workingBatches;

                    // C. Remove sold IMEIs from variant.imeis
                    let remainingImeis = variant.imeis;
                    if (Array.isArray(remainingImeis) && soldImeiSet.size > 0) {
                        remainingImeis = remainingImeis.filter((bi) => {
                            const im1 = typeof bi === 'object' ? (bi.imei1 || '') : String(bi || '');
                            const im2 = typeof bi === 'object' ? (bi.imei2 || '') : '';
                            return (!im1 || !soldImeiSet.has(im1.trim().toLowerCase())) &&
                                (!im2 || !soldImeiSet.has(im2.trim().toLowerCase()));
                        });
                    }

                    return {
                        ...variant,
                        quantity: newQuantity,
                        batches: updatedBatches,
                        imeis: remainingImeis,
                        updatedAt: new Date()
                    };
                });

                const remainingUnbatchedQty = Math.max(0, soldQty - deductedQty);
                const totalBaseCost = Math.round(deductedBaseCost + remainingUnbatchedQty * fallbackBaseUnitCost);
                let totalExtraCost = Math.round(
                    deductedExtraCost + remainingUnbatchedQty * Math.max(0, fallbackEffectiveUnitCost - fallbackBaseUnitCost)
                );
                if (product.isExchange && product.exchangeNo) {
                    totalExtraCost += Math.round((exchangeRepairCostMap.get(product.exchangeNo) || 0) * soldQty);
                }
                const totalItemCost = Math.round(totalBaseCost + totalExtraCost);
                soldItem.baseCostPrice = Math.round(totalBaseCost / soldQty);
                soldItem.totalBaseCost = totalBaseCost;
                soldItem.extraUnitCost = Math.round(totalExtraCost / soldQty);
                soldItem.totalExtraCost = totalExtraCost;
                soldItem.totalCost = totalItemCost;
                soldItem.costPrice = Math.round(totalItemCost / soldQty);
                if (matchedBatchSupplierId) soldItem.supplierId = matchedBatchSupplierId;
                if (matchedBatchSupplierName) soldItem.supplierName = matchedBatchSupplierName;
                if (matchedBatchInvoiceNo) soldItem.purchaseInvoiceNo = matchedBatchInvoiceNo;

                let resolvedWarranty = 0;
                if (matchedBatchWarranty !== null) {
                    resolvedWarranty = matchedBatchWarranty;
                } else if (matchedBatchInvoiceNo) {
                    const matchedPurchase = await purchaseCollection.findOne(
                        {
                            invoiceNo: matchedBatchInvoiceNo,
                            $or: [{ productId: product._id }, { productId: product._id.toString() }]
                        },
                        { projection: { warranty: 1 } }
                    );
                    if (matchedPurchase && matchedPurchase.warranty !== undefined && matchedPurchase.warranty !== null) {
                        resolvedWarranty = Math.max(0, Math.round(Number(matchedPurchase.warranty) || 0));
                    } else if (product.warranty !== undefined && product.warranty !== null) {
                        resolvedWarranty = Math.max(0, Math.round(Number(product.warranty) || 0));
                    } else {
                        resolvedWarranty = Math.max(0, Math.round(Number(soldItem.warranty) || 0));
                    }
                } else if (product.warranty !== undefined && product.warranty !== null) {
                    resolvedWarranty = Math.max(0, Math.round(Number(product.warranty) || 0));
                } else {
                    resolvedWarranty = Math.max(0, Math.round(Number(soldItem.warranty) || 0));
                }
                soldItem.warranty = Math.max(0, Math.round(resolvedWarranty));
            }

            const bulkOperations = [];
            for (const product of productMap.values()) {
                const totalStock = product.variants.reduce((sum, v) => sum + (Number(v.quantity) || 0), 0);
                bulkOperations.push({
                    updateOne: {
                        filter: { _id: product._id },
                        update: {
                            $set: {
                                variants: product.variants,
                                quantity: totalStock,
                                updatedAt: new Date()
                            }
                        }
                    }
                });
            }

            if (bulkOperations.length > 0) {
                await productCollection.bulkWrite(bulkOperations, { ordered: false });
            }
        }

        // 3. Save sale invoice record in salesCollection
        const saleTotalCost = Math.round(
            saleData.items.reduce((sum, it) => sum + (Number(it.totalCost) || 0), 0)
        );
        const netSaleRevenue = Math.round(
            Math.max(
                0,
                (Number(saleData.totalPayable) || 0) -
                    (Number(saleData.deliveryFee) || 0) -
                    (Number(saleData.refundAmount) || 0)
            )
        );
        saleData.totalCost = saleTotalCost;
        saleData.grossProfit = Math.round(netSaleRevenue - saleTotalCost);

        let result;
        try {
            result = await salesCollection.insertOne(saleData);
        } catch (insertErr) {
            if (insertErr.code === 11000) {
                delete saleData._id;
                saleData.invoiceNo = generateInvoiceNo();
                result = await salesCollection.insertOne(saleData);
            } else {
                throw insertErr;
            }
        }

        res.send({
            success: true,
            insertedId: result.insertedId,
            invoiceNo: saleData.invoiceNo
        });
    } catch (err) {
        console.error("Error processing sale:", err);
        res.status(500).send({ message: "Failed to process sale" });
    }
};

const collectSaleDue = async (req, res) => {
    const { salesCollection } = getCollections();

    try {
        const id = String(req.params.id || '').trim();
        if (!id) {
            return res.status(400).send({ success: false, message: "Sale ID is required" });
        }

        const rawAmount = req.body?.amount;
        const parsedAmount = Number(rawAmount);
        if (rawAmount === undefined || rawAmount === null || rawAmount === '' || !Number.isFinite(parsedAmount)) {
            return res.status(400).send({ success: false, message: "A valid payment amount is required" });
        }

        const amount = round2(parsedAmount);
        if (amount <= 0) {
            return res.status(400).send({ success: false, message: "Payment amount must be greater than 0" });
        }

        const ALLOWED_METHODS = ["Cash", "bKash", "Nagad", "Card", "Rocket", "Bank Transfer", "Others"];
        const requestedMethod = String(req.body?.paymentMethod || 'Cash').trim();
        const matchedMethod = ALLOWED_METHODS.find((m) => m.toLowerCase() === requestedMethod.toLowerCase());
        const paymentMethod = matchedMethod || requestedMethod || "Cash";

        const note = String(req.body?.note || '').trim() || "Due payment collected";

        const query = ObjectId.isValid(id)
            ? { $or: [{ _id: new ObjectId(id) }, { invoiceNo: id }] }
            : { invoiceNo: id };

        const sale = await salesCollection.findOne(query, {
            projection: {
                _id: 1,
                invoiceNo: 1,
                totalPayable: 1,
                paidAmount: 1,
                dueAmount: 1,
                paymentStatus: 1,
                orderStatus: 1,
                isExchange: 1,
                cashPaid: 1,
                paymentMethod: 1,
                payments: 1
            }
        });

        if (!sale) {
            return res.status(404).send({ success: false, message: "Sale record not found" });
        }

        if (String(sale.orderStatus || '').toLowerCase() === 'cancelled') {
            return res.status(400).send({ success: false, message: "Cannot collect due payment on a cancelled sale" });
        }

        const currentDue = round2(Math.max(0, Number(sale.dueAmount) || 0));
        if (currentDue <= 0) {
            return res.status(400).send({ success: false, message: "This sale has no remaining due balance" });
        }

        if (amount > currentDue) {
            return res.status(400).send({
                success: false,
                message: `Payment amount cannot exceed remaining due balance (${currentDue})`
            });
        }

        const newPaidAmount = round2((Number(sale.paidAmount) || 0) + amount);
        const newDueAmount = round2(Math.max(0, currentDue - amount));
        const newPaymentStatus = newDueAmount === 0 ? "paid" : (newPaidAmount > 0 ? "partial" : "due");

        const paymentEntry = {
            paymentId: generatePaymentId(),
            type: "due_collection",
            method: paymentMethod,
            amount,
            date: new Date(),
            note,
            remainingDue: newDueAmount
        };

        const setPayload = {
            paidAmount: newPaidAmount,
            dueAmount: newDueAmount,
            paymentStatus: newPaymentStatus,
            updatedAt: new Date()
        };

        if (sale.isExchange) {
            setPayload.cashPaid = round2((Number(sale.cashPaid) || 0) + amount);
            if (!sale.paymentMethod || sale.paymentMethod === "Exchange") {
                setPayload.paymentMethod = `Split (Exchange + ${paymentMethod})`;
            }
        }

        const updateOp = Array.isArray(sale.payments)
            ? { $set: setPayload, $push: { payments: paymentEntry } }
            : { $set: { ...setPayload, payments: [paymentEntry] } };

        const updatedResult = await salesCollection.findOneAndUpdate(
            {
                _id: sale._id,
                dueAmount: { $gte: amount - 0.005 }
            },
            updateOp,
            { returnDocument: 'after' }
        );

        const updatedSale = updatedResult && (updatedResult._id ? updatedResult : updatedResult.value);
        if (!updatedSale) {
            return res.status(409).send({
                success: false,
                message: "Due balance changed concurrently. Please refresh and try again."
            });
        }

        res.send({
            success: true,
            message: newDueAmount === 0
                ? "Due payment collected in full"
                : `Collected ${amount} successfully`,
            sale: updatedSale,
            payment: paymentEntry
        });
    } catch (err) {
        console.error("Error collecting sale due payment:", err);
        res.status(500).send({ success: false, message: "Failed to collect due payment" });
    }
};

function mergeUniqueImeis(existingList, additions) {
    const result = Array.isArray(existingList) ? [...existingList] : [];
    const seen = new Set(result.map(getImeiLowerKey).filter(Boolean));
    for (const im of (Array.isArray(additions) ? additions : [])) {
        const key = getImeiLowerKey(im);
        if (key && !seen.has(key)) {
            seen.add(key);
            result.push(im);
        }
    }
    return result;
}

function restockVariantInventory(variant, saleItem, returnQty, matchedImeis, returnNo, saleInvoiceNo, now) {
    const updatedImeis = matchedImeis.length > 0
        ? mergeUniqueImeis(variant.imeis, matchedImeis)
        : variant.imeis;

    let qtyToRestore = returnQty;
    let imeiCursor = 0;
    const batches = Array.isArray(variant.batches) ? variant.batches.map((b) => ({ ...b })) : [];

    if (batches.length > 0) {
        const targetBasePrice = Number(saleItem?.baseCostPrice);
        const hasTargetBase = Number.isFinite(targetBasePrice) && targetBasePrice > 0;

        // Restore into depleted batches in reverse order, preferring matching unit base cost first
        const candidateIndices = [];
        if (hasTargetBase) {
            for (let i = batches.length - 1; i >= 0; i--) {
                const b = batches[i];
                const cap = Math.max(0, (Number(b.receivedQuantity) || 0) - (Number(b.remainingQuantity) || 0));
                if (cap > 0 && Number(b.purchasePrice) === targetBasePrice) {
                    candidateIndices.push(i);
                }
            }
        }
        for (let i = batches.length - 1; i >= 0; i--) {
            if (candidateIndices.includes(i)) continue;
            const b = batches[i];
            const cap = Math.max(0, (Number(b.receivedQuantity) || 0) - (Number(b.remainingQuantity) || 0));
            if (cap > 0) {
                candidateIndices.push(i);
            }
        }

        for (const bIdx of candidateIndices) {
            if (qtyToRestore <= 0) break;
            const batch = batches[bIdx];
            const recQty = Math.max(0, Number(batch.receivedQuantity) || 0);
            const curRem = Math.max(0, Number(batch.remainingQuantity) || 0);
            const capacity = Math.max(0, recQty - curRem);
            const restoreAmt = Math.min(qtyToRestore, capacity);
            if (restoreAmt <= 0) continue;

            const nextRem = curRem + restoreAmt;
            let nextRemExtra = batch.remainingExtraCost;
            if (batch.allocatedExtraCost !== undefined && batch.allocatedExtraCost !== null && recQty > 0) {
                const allocExtra = Math.max(0, Number(batch.allocatedExtraCost) || 0);
                nextRemExtra = nextRem >= recQty
                    ? allocExtra
                    : Math.round((allocExtra * nextRem) / recQty);
            }

            const batchImeisSlice = matchedImeis.slice(imeiCursor, imeiCursor + restoreAmt);
            imeiCursor += batchImeisSlice.length;

            batches[bIdx] = {
                ...batch,
                remainingQuantity: nextRem,
                ...(nextRemExtra !== undefined ? { remainingExtraCost: nextRemExtra } : {}),
                ...(batchImeisSlice.length > 0 || batch.imeis !== undefined
                    ? { imeis: mergeUniqueImeis(batch.imeis, batchImeisSlice) }
                    : {})
            };

            qtyToRestore -= restoreAmt;
        }
    }

    if (qtyToRestore > 0) {
        const overflowImeis = matchedImeis.slice(imeiCursor);
        const unitBase = Math.round(Math.max(0, Number(saleItem?.baseCostPrice ?? saleItem?.costPrice) || 0));
        const unitExtra = Math.round(Math.max(0, Number(saleItem?.extraUnitCost) || 0));
        const overflowExtra = Math.round(unitExtra * qtyToRestore);
        batches.push({
            batchId: new ObjectId().toString(),
            invoiceNo: `${returnNo} (${saleInvoiceNo || 'RETURN'})`,
            supplierId: null,
            supplierName: 'Customer Return',
            supplierType: 'return',
            purchasePrice: unitBase,
            receivedQuantity: qtyToRestore,
            remainingQuantity: qtyToRestore,
            allocatedExtraCost: overflowExtra,
            remainingExtraCost: overflowExtra,
            imeis: overflowImeis,
            purchaseDate: now.toISOString(),
            createdAt: now
        });
    }

    return {
        ...variant,
        quantity: Math.max(0, (Number(variant.quantity) || 0) + returnQty),
        batches,
        imeis: updatedImeis,
        updatedAt: now
    };
}

const returnSale = async (req, res) => {
    const { salesCollection, productCollection, purchaseCollection } = getCollections();

    try {
        const id = String(req.params.id || '').trim();
        if (!id) {
            return res.status(400).send({ success: false, message: "Sale ID is required" });
        }

        const query = ObjectId.isValid(id)
            ? { $or: [{ _id: new ObjectId(id) }, { invoiceNo: id }] }
            : { invoiceNo: id };

        const sale = await salesCollection.findOne(query);
        if (!sale) {
            return res.status(404).send({ success: false, message: "Sale record not found" });
        }

        if (String(sale.orderStatus || '').toLowerCase() === 'cancelled') {
            return res.status(400).send({ success: false, message: "Cannot return a cancelled sale" });
        }

        if (sale.isExchange === true || String(sale.saleType || '').toLowerCase() === 'exchange') {
            return res.status(400).send({
                success: false,
                message: "Exchange sales must be managed from the Exchange module"
            });
        }

        const saleItems = Array.isArray(sale.items) ? sale.items : [];
        if (saleItems.length === 0) {
            return res.status(400).send({ success: false, message: "Sale has no items to return" });
        }

        const allAlreadyReturned = saleItems.every(
            (it) => (Number(it?.returnedQuantity) || 0) >= Math.max(1, Number(it?.quantity) || 1)
        );
        if (String(sale.returnStatus || 'none').toLowerCase() === 'fully_returned' || allAlreadyReturned) {
            return res.status(400).send({
                success: false,
                message: "All items in this sale have already been returned"
            });
        }

        const reqItems = Array.isArray(req.body?.items) ? req.body.items : [];
        if (reqItems.length === 0) {
            return res.status(400).send({
                success: false,
                message: "Select at least one item to return"
            });
        }

        const seenIndices = new Set();
        const validatedReturns = [];

        for (const reqItem of reqItems) {
            const itemIndex = Number(reqItem?.itemIndex);
            if (!Number.isInteger(itemIndex) || itemIndex < 0 || itemIndex >= saleItems.length) {
                return res.status(400).send({
                    success: false,
                    message: "Invalid item index in return request"
                });
            }
            if (seenIndices.has(itemIndex)) {
                return res.status(400).send({
                    success: false,
                    message: "Duplicate item index in return request"
                });
            }
            seenIndices.add(itemIndex);

            const saleItem = saleItems[itemIndex];
            const origQty = Math.max(1, Number(saleItem.quantity) || 1);
            const alreadyReturnedQty = Math.max(0, Number(saleItem.returnedQuantity) || 0);
            const remainingQty = Math.max(0, origQty - alreadyReturnedQty);

            const reqQty = Number(reqItem?.quantity);
            if (!Number.isInteger(reqQty) || reqQty < 1 || reqQty > remainingQty) {
                return res.status(400).send({
                    success: false,
                    message: `Invalid return quantity for ${saleItem.name || 'item'} (max ${remainingQty})`
                });
            }

            const soldImeis = Array.isArray(saleItem.imeis)
                ? saleItem.imeis.map(normalizeImeiObj).filter(Boolean)
                : [];
            const alreadyReturnedImeis = Array.isArray(saleItem.returnedImeis)
                ? saleItem.returnedImeis
                : [];

            let matchedImeis = [];
            if (soldImeis.length > 0) {
                const reqImeis = Array.isArray(reqItem?.imeis) ? reqItem.imeis : [];
                if (reqImeis.length !== reqQty) {
                    return res.status(400).send({
                        success: false,
                        message: `Select exact IMEI(s) (${reqQty}) for ${saleItem.name || 'item'}`
                    });
                }

                const soldImeiMap = new Map(soldImeis.map((im) => [im.imei1.toLowerCase(), im]));
                const returnedKeySet = new Set(alreadyReturnedImeis.map(getImeiLowerKey).filter(Boolean));
                const pickedKeys = new Set();

                for (const rawIm of reqImeis) {
                    const key = getImeiLowerKey(rawIm);
                    if (!key || !soldImeiMap.has(key)) {
                        return res.status(400).send({
                            success: false,
                            message: `IMEI "${rawIm?.imei1 || rawIm}" does not belong to ${saleItem.name || 'this item'}`
                        });
                    }
                    if (returnedKeySet.has(key)) {
                        return res.status(400).send({
                            success: false,
                            message: `IMEI "${soldImeiMap.get(key).imei1}" has already been returned`
                        });
                    }
                    if (pickedKeys.has(key)) {
                        return res.status(400).send({
                            success: false,
                            message: `Duplicate IMEI "${soldImeiMap.get(key).imei1}" selected`
                        });
                    }
                    pickedKeys.add(key);
                    matchedImeis.push(soldImeiMap.get(key));
                }
            }

            validatedReturns.push({
                itemIndex,
                saleItem,
                reqQty,
                origQty,
                alreadyReturnedQty,
                alreadyReturnedImeis,
                matchedImeis
            });
        }

        const totalPayable = round2(Math.max(0, Number(sale.totalPayable) || 0));
        const existingRefundAmount = round2(Math.max(0, Number(sale.refundAmount) || 0));
        const maxReturnCredit = round2(Math.max(0, totalPayable - existingRefundAmount));

        const rawRefund = req.body?.refundAmount;
        const parsedRefund = Number(rawRefund);
        if (rawRefund === undefined || rawRefund === null || rawRefund === '' || !Number.isFinite(parsedRefund)) {
            return res.status(400).send({
                success: false,
                message: "A valid return credit amount is required"
            });
        }

        const returnAmount = round2(parsedRefund);
        if (returnAmount < 0 || returnAmount > maxReturnCredit) {
            return res.status(400).send({
                success: false,
                message: `Return credit amount must be between 0 and ${maxReturnCredit}`
            });
        }

        const currentDue = round2(Math.max(0, Number(sale.dueAmount) || 0));
        const currentPaid = round2(Math.max(0, Number(sale.paidAmount) || 0));
        const dueAdjusted = round2(Math.min(currentDue, returnAmount));
        const cashRefund = round2(Math.max(0, returnAmount - dueAdjusted));
        const newDueAmount = round2(Math.max(0, currentDue - dueAdjusted));
        const newPaidAmount = round2(Math.max(0, currentPaid - cashRefund));
        const newRefundAmount = round2(existingRefundAmount + returnAmount);
        const newPaymentStatus = newDueAmount === 0 ? "paid" : (newPaidAmount > 0 ? "partial" : "due");

        const ALLOWED_METHODS = ["Cash", "bKash", "Nagad", "Card", "Rocket", "Bank Transfer", "Others"];
        const requestedMethod = String(req.body?.refundMethod || 'Cash').trim();
        const matchedMethod = ALLOWED_METHODS.find((m) => m.toLowerCase() === requestedMethod.toLowerCase());
        const resolvedRefundMethod = matchedMethod || requestedMethod || "Cash";

        const shouldRestock = req.body?.restock !== false;
        const cleanReason = String(req.body?.reason || '').trim() || "Customer return";
        const now = new Date();
        const returnNo = generateSaleReturnNo();

        const updatedItems = saleItems.map((it) => ({ ...it }));
        const returnedItemSnapshots = [];

        for (const entry of validatedReturns) {
            const {
                itemIndex,
                saleItem,
                reqQty,
                origQty,
                alreadyReturnedQty,
                alreadyReturnedImeis,
                matchedImeis
            } = entry;

            const newReturnedQty = alreadyReturnedQty + reqQty;
            const mergedReturnedImeis = [...alreadyReturnedImeis, ...matchedImeis];
            const itemReturnStatus = newReturnedQty >= origQty ? 'fully_returned' : 'partial';

            updatedItems[itemIndex] = {
                ...updatedItems[itemIndex],
                returnedQuantity: newReturnedQty,
                returnedImeis: mergedReturnedImeis,
                returnStatus: itemReturnStatus
            };

            returnedItemSnapshots.push({
                itemIndex,
                productId: saleItem.productId || null,
                variantId: saleItem.variantId || null,
                name: saleItem.name || 'Item',
                variantTitle: saleItem.variantTitle || 'Standard',
                barcode: saleItem.barcode || '',
                quantity: reqQty,
                unitPrice: Number(saleItem.unitPrice) || 0,
                imeis: matchedImeis
            });
        }

        const isFullReturn = updatedItems.every(
            (it) => (Number(it.returnedQuantity) || 0) >= Math.max(1, Number(it.quantity) || 1)
        );
        const newReturnStatus = isFullReturn ? 'fully_returned' : 'partial';

        const draftUpdatedSale = {
            ...sale,
            items: updatedItems,
            refundAmount: newRefundAmount
        };
        const profitStats = await enrichSalesWithProfit(
            [draftUpdatedSale],
            productCollection,
            purchaseCollection
        );

        const returnRecord = {
            returnNo,
            returnId: returnNo,
            returnDate: now,
            date: now,
            reason: cleanReason,
            restock: shouldRestock,
            refundAmount: returnAmount,
            dueAdjusted,
            cashRefunded: cashRefund,
            refundMethod: cashRefund > 0 ? resolvedRefundMethod : "Due Adjustment",
            items: returnedItemSnapshots
        };

        const setPayload = {
            items: updatedItems,
            returnStatus: newReturnStatus,
            refundAmount: newRefundAmount,
            dueAmount: newDueAmount,
            paidAmount: newPaidAmount,
            paymentStatus: newPaymentStatus,
            totalCost: profitStats.totalCost,
            grossProfit: profitStats.totalProfit,
            updatedAt: now
        };

        const updateOp = Array.isArray(sale.returns)
            ? { $set: setPayload, $push: { returns: returnRecord } }
            : { $set: { ...setPayload, returns: [returnRecord] } };

        const atomicFilter = {
            _id: sale._id,
            $or: [
                { refundAmount: existingRefundAmount },
                ...(existingRefundAmount === 0 ? [{ refundAmount: { $exists: false } }] : [])
            ]
        };

        const updatedResult = await salesCollection.findOneAndUpdate(
            atomicFilter,
            updateOp,
            { returnDocument: 'after' }
        );

        const updatedSale = updatedResult && (updatedResult._id ? updatedResult : updatedResult.value);
        if (!updatedSale) {
            return res.status(409).send({
                success: false,
                message: "Sale record changed concurrently. Please refresh and try again."
            });
        }

        if (shouldRestock) {
            const productIdsToRestock = [
                ...new Set(
                    validatedReturns
                        .map((entry) => entry.saleItem?.productId)
                        .filter((pid) => pid && ObjectId.isValid(pid))
                        .map((pid) => pid.toString())
                )
            ].map((pid) => new ObjectId(pid));

            if (productIdsToRestock.length > 0) {
                const fetchedProducts = await productCollection
                    .find({ _id: { $in: productIdsToRestock } })
                    .toArray();
                const productMap = new Map(fetchedProducts.map((p) => [p._id.toString(), p]));

                for (const entry of validatedReturns) {
                    const { saleItem, reqQty, matchedImeis } = entry;
                    if (!saleItem?.productId) continue;

                    const prod = productMap.get(saleItem.productId.toString());
                    if (!prod || !Array.isArray(prod.variants) || prod.variants.length === 0) continue;

                    const sVarId = String(saleItem.variantId || '').trim();
                    const sBarcode = String(saleItem.barcode || '').trim().toLowerCase();
                    const sTitle = String(saleItem.variantTitle || '').trim().toLowerCase();

                    let matchedIdx = prod.variants.findIndex(
                        (v) => sVarId && String(v.variantId || '').trim() === sVarId
                    );
                    if (matchedIdx === -1 && sBarcode) {
                        matchedIdx = prod.variants.findIndex(
                            (v) => String(v.barcode || '').trim().toLowerCase() === sBarcode
                        );
                    }
                    if (matchedIdx === -1 && sTitle) {
                        matchedIdx = prod.variants.findIndex(
                            (v) => String(v.title || '').trim().toLowerCase() === sTitle
                        );
                    }
                    if (matchedIdx === -1 && prod.variants.length === 1) {
                        matchedIdx = 0;
                    }
                    if (matchedIdx === -1) continue;

                    prod.variants[matchedIdx] = restockVariantInventory(
                        prod.variants[matchedIdx],
                        saleItem,
                        reqQty,
                        matchedImeis,
                        returnNo,
                        sale.invoiceNo,
                        now
                    );
                }

                const bulkOperations = [];
                for (const prod of productMap.values()) {
                    const totalStock = prod.variants.reduce(
                        (sum, v) => sum + (Number(v.quantity) || 0),
                        0
                    );
                    bulkOperations.push({
                        updateOne: {
                            filter: { _id: prod._id },
                            update: {
                                $set: {
                                    variants: prod.variants,
                                    quantity: totalStock,
                                    updatedAt: now
                                }
                            }
                        }
                    });
                }

                if (bulkOperations.length > 0) {
                    await productCollection.bulkWrite(bulkOperations, { ordered: false });
                }
            }
        }

        res.send({
            success: true,
            message: isFullReturn
                ? `Sale ${sale.invoiceNo} returned in full`
                : `Partial return (${returnNo}) processed successfully`,
            returnRecord,
            sale: updatedSale
        });
    } catch (err) {
        console.error("Error processing sale return:", err);
        res.status(500).send({ success: false, message: "Failed to process sale return" });
    }
};

const deleteSale = async (req, res) => {
    const {
        salesCollection,
        productCollection,
        returnCollection,
        damagedItemCollection
    } = getCollections();

    try {
        const id = String(req.params.id || '').trim();
        if (!id) {
            return res.status(400).send({ success: false, message: "Sale ID is required" });
        }

        const query = ObjectId.isValid(id)
            ? { $or: [{ _id: new ObjectId(id) }, { invoiceNo: id }] }
            : { invoiceNo: id };

        const sale = await salesCollection.findOne(query);
        if (!sale) {
            return res.status(404).send({ success: false, message: "Sale record not found" });
        }

        // 1. Guard: exchange-linked sales must be deleted from All Exchanges
        const isExchangeSale = Boolean(
            sale.isExchange || sale.saleType === 'exchange' || sale.exchangeId || sale.exchangeNo
        );
        if (isExchangeSale) {
            return res.status(400).send({
                success: false,
                message: "Cannot delete an exchange-linked sale directly. Please delete it from the All Exchanges page so trade-in inventory and exchange records stay in sync."
            });
        }

        // 2. Guard: sales with embedded or live return/damage records must undo returns first
        const hasEmbeddedReturns =
            String(sale.returnStatus || 'none').toLowerCase() !== 'none' ||
            (Array.isArray(sale.returns) && sale.returns.length > 0) ||
            Number(sale.refundAmount) > 0 ||
            Number(sale.cashRefunded) > 0 ||
            (Array.isArray(sale.items) && sale.items.some((it) => Number(it?.returnedQuantity) > 0));

        const [linkedReturnDoc, linkedDamagedDoc] = await Promise.all([
            returnCollection.findOne(
                { $or: [{ saleId: sale._id }, { saleIdStr: sale._id.toString() }] },
                { projection: { _id: 1, returnNo: 1 } }
            ),
            damagedItemCollection.findOne(
                { $or: [{ saleId: sale._id }, { saleId: sale._id.toString() }] },
                { projection: { _id: 1 } }
            )
        ]);

        if (hasEmbeddedReturns || linkedReturnDoc || linkedDamagedDoc) {
            return res.status(400).send({
                success: false,
                message: `Cannot delete sale ${sale.invoiceNo || sale._id} because it has linked return/damage record(s). Please delete/undo the return(s) from the Returns page first.`
            });
        }

        // 3. Pre-load affected products before deleting the sale document
        const saleItems = Array.isArray(sale.items) ? sale.items : [];
        const uniqueProductIds = [
            ...new Set(
                saleItems
                    .map((it) => it?.productId)
                    .filter((pid) => pid && ObjectId.isValid(pid))
                    .map((pid) => pid.toString())
            )
        ].map((pid) => new ObjectId(pid));

        const productMap = new Map();
        if (uniqueProductIds.length > 0) {
            const fetchedProducts = await productCollection
                .find({ _id: { $in: uniqueProductIds } })
                .toArray();
            for (const prod of fetchedProducts) {
                productMap.set(prod._id.toString(), prod);
            }
        }

        // 4. Atomically claim and delete the sale document to prevent concurrent double-restock
        const deleteRes = await salesCollection.findOneAndDelete({
            _id: sale._id,
            isExchange: { $ne: true },
            saleType: { $ne: 'exchange' },
            $or: [
                { returnStatus: { $exists: false } },
                { returnStatus: 'none' },
                { returnStatus: '' },
                { returnStatus: null }
            ]
        });
        const deletedSale = deleteRes && (deleteRes._id ? deleteRes : deleteRes.value);
        if (!deletedSale) {
            return res.status(409).send({
                success: false,
                message: 'Sale was already deleted or modified concurrently. Please refresh.'
            });
        }

        // 5. Restore sold stock, batches, remainingExtraCost, and IMEIs back to products
        const restoreDeletedSaleVariant = (variant, soldItem, returnQty, matchedImeis, refNo, saleInvoiceNo, ts) => {
            const updatedImeis = matchedImeis.length > 0
                ? mergeUniqueImeis(variant.imeis, matchedImeis)
                : variant.imeis;

            let qtyToRestore = returnQty;
            let imeiCursor = 0;
            const batches = Array.isArray(variant.batches) ? variant.batches.map((b) => ({ ...b })) : [];

            if (batches.length > 0) {
                const targetInvoice = String(soldItem?.purchaseInvoiceNo || '').trim().toLowerCase();
                const targetBasePrice = Number(soldItem?.baseCostPrice);
                const hasTargetBase = Number.isFinite(targetBasePrice) && targetBasePrice > 0;

                const candidateIndices = [];
                const pushUnique = (idx) => {
                    if (!candidateIndices.includes(idx)) candidateIndices.push(idx);
                };
                const getCap = (b) =>
                    Math.max(0, (Number(b.receivedQuantity) || 0) - (Number(b.remainingQuantity) || 0));

                // Priority 1: Exact purchaseInvoiceNo + matching base cost
                if (targetInvoice && hasTargetBase) {
                    for (let i = batches.length - 1; i >= 0; i--) {
                        const b = batches[i];
                        if (
                            getCap(b) > 0 &&
                            String(b.invoiceNo || '').trim().toLowerCase() === targetInvoice &&
                            Number(b.purchasePrice) === targetBasePrice
                        ) {
                            pushUnique(i);
                        }
                    }
                }
                // Priority 2: Exact purchaseInvoiceNo
                if (targetInvoice) {
                    for (let i = batches.length - 1; i >= 0; i--) {
                        const b = batches[i];
                        if (getCap(b) > 0 && String(b.invoiceNo || '').trim().toLowerCase() === targetInvoice) {
                            pushUnique(i);
                        }
                    }
                }
                // Priority 3: Matching unit base cost (reverse order)
                if (hasTargetBase) {
                    for (let i = batches.length - 1; i >= 0; i--) {
                        const b = batches[i];
                        if (getCap(b) > 0 && Number(b.purchasePrice) === targetBasePrice) {
                            pushUnique(i);
                        }
                    }
                }
                // Priority 4: Any depleted batch (reverse order)
                for (let i = batches.length - 1; i >= 0; i--) {
                    if (getCap(batches[i]) > 0) {
                        pushUnique(i);
                    }
                }

                for (const bIdx of candidateIndices) {
                    if (qtyToRestore <= 0) break;
                    const batch = batches[bIdx];
                    const recQty = Math.max(0, Number(batch.receivedQuantity) || 0);
                    const curRem = Math.max(0, Number(batch.remainingQuantity) || 0);
                    const capacity = Math.max(0, recQty - curRem);
                    const restoreAmt = Math.min(qtyToRestore, capacity);
                    if (restoreAmt <= 0) continue;

                    const nextRem = curRem + restoreAmt;
                    let nextRemExtra = batch.remainingExtraCost;
                    if (batch.allocatedExtraCost !== undefined && batch.allocatedExtraCost !== null && recQty > 0) {
                        const allocExtra = Math.max(0, Number(batch.allocatedExtraCost) || 0);
                        nextRemExtra = nextRem >= recQty
                            ? allocExtra
                            : Math.round((allocExtra * nextRem) / recQty);
                    }

                    const batchImeisSlice = matchedImeis.slice(imeiCursor, imeiCursor + restoreAmt);
                    imeiCursor += batchImeisSlice.length;

                    batches[bIdx] = {
                        ...batch,
                        remainingQuantity: nextRem,
                        ...(nextRemExtra !== undefined ? { remainingExtraCost: nextRemExtra } : {}),
                        ...(batchImeisSlice.length > 0 || batch.imeis !== undefined
                            ? { imeis: mergeUniqueImeis(batch.imeis, batchImeisSlice) }
                            : {})
                    };

                    qtyToRestore -= restoreAmt;
                }
            }

            if (qtyToRestore > 0) {
                const overflowImeis = matchedImeis.slice(imeiCursor);
                const unitBase = Math.round(
                    Math.max(0, Number(soldItem?.baseCostPrice ?? soldItem?.costPrice) || 0)
                );
                const unitExtra = Math.round(Math.max(0, Number(soldItem?.extraUnitCost) || 0));
                const overflowExtra = Math.round(unitExtra * qtyToRestore);
                batches.push({
                    batchId: new ObjectId().toString(),
                    invoiceNo: `${refNo} (${saleInvoiceNo || 'SALE-DELETE'})`,
                    supplierId: soldItem?.supplierId || null,
                    supplierName: soldItem?.supplierName || 'Sale Reversal',
                    supplierType: 'return',
                    purchasePrice: unitBase,
                    receivedQuantity: qtyToRestore,
                    remainingQuantity: qtyToRestore,
                    allocatedExtraCost: overflowExtra,
                    remainingExtraCost: overflowExtra,
                    imeis: overflowImeis,
                    purchaseDate: ts.toISOString(),
                    createdAt: ts
                });
            }

            return {
                ...variant,
                quantity: Math.max(0, (Number(variant.quantity) || 0) + returnQty),
                batches,
                imeis: updatedImeis,
                updatedAt: ts
            };
        };

        const now = new Date();
        const touchedProductIds = new Set();
        let restoredUnits = 0;

        for (const soldItem of Array.isArray(deletedSale.items) ? deletedSale.items : []) {
            if (!soldItem?.productId || !ObjectId.isValid(soldItem.productId)) continue;
            const product = productMap.get(soldItem.productId.toString());
            if (!product || !Array.isArray(product.variants)) continue;

            const qtyToRestore = Math.max(
                0,
                (Number(soldItem.quantity) || 0) - (Number(soldItem.returnedQuantity) || 0)
            );
            if (qtyToRestore <= 0) continue;

            const vIdx = findMatchingVariantIndex(product.variants, soldItem);
            if (vIdx === -1) continue;

            const returnedCounts = new Map();
            for (const ri of (Array.isArray(soldItem.returnedImeis) ? soldItem.returnedImeis : [])) {
                const k = getImeiLowerKey(ri);
                if (k) returnedCounts.set(k, (returnedCounts.get(k) || 0) + 1);
            }
            const issuedImeisPool = [
                ...(Array.isArray(soldItem.imeis) ? soldItem.imeis : []),
                ...(Array.isArray(soldItem.replacementImeis) ? soldItem.replacementImeis : [])
            ];
            const imeisToRestore = issuedImeisPool
                .map(normalizeImeiObj)
                .filter((im) => {
                    if (!im) return false;
                    const k = getImeiLowerKey(im);
                    if (!k) return false;
                    const rem = returnedCounts.get(k) || 0;
                    if (rem > 0) {
                        returnedCounts.set(k, rem - 1);
                        return false;
                    }
                    return true;
                });

            product.variants[vIdx] = restoreDeletedSaleVariant(
                product.variants[vIdx],
                soldItem,
                qtyToRestore,
                imeisToRestore,
                `DEL-${deletedSale.invoiceNo || deletedSale._id}`,
                deletedSale.invoiceNo || 'SALE-DELETE',
                now
            );

            touchedProductIds.add(product._id.toString());
            restoredUnits += qtyToRestore;
        }

        const bulkOperations = [];
        for (const pid of touchedProductIds) {
            const product = productMap.get(pid);
            if (!product) continue;
            const totalStock = product.variants.reduce((sum, v) => sum + (Number(v.quantity) || 0), 0);
            bulkOperations.push({
                updateOne: {
                    filter: { _id: product._id },
                    update: {
                        $set: {
                            variants: product.variants,
                            quantity: totalStock,
                            updatedAt: now
                        }
                    }
                }
            });
        }

        if (bulkOperations.length > 0) {
            await productCollection.bulkWrite(bulkOperations, { ordered: false });
        }

        res.send({
            success: true,
            message: `Invoice #${deletedSale.invoiceNo || deletedSale._id} deleted and inventory restored`,
            deletedId: deletedSale._id,
            invoiceNo: deletedSale.invoiceNo || null,
            restoredUnits
        });
    } catch (err) {
        console.error("Error deleting sale:", err);
        res.status(500).send({ success: false, message: "Failed to delete sale" });
    }
};

const updateSale = async (req, res) => {
    const {
        salesCollection,
        productCollection,
        purchaseCollection,
        returnCollection,
        damagedItemCollection
    } = getCollections();

    try {
        const id = String(req.params.id || '').trim();
        if (!id) {
            return res.status(400).send({ success: false, message: "Sale ID is required" });
        }

        const query = ObjectId.isValid(id)
            ? { $or: [{ _id: new ObjectId(id) }, { invoiceNo: id }] }
            : { invoiceNo: id };

        const sale = await salesCollection.findOne(query);
        if (!sale) {
            return res.status(404).send({ success: false, message: "Sale record not found" });
        }

        // 1. Block cancelled sales
        if (String(sale.orderStatus || '').toLowerCase() === 'cancelled') {
            return res.status(400).send({
                success: false,
                message: "Cancelled sales cannot be edited."
            });
        }

        // 2. Block exchange-linked sales
        const isExchangeSale = Boolean(
            sale.isExchange || sale.saleType === 'exchange' || sale.exchangeId || sale.exchangeNo
        );
        if (isExchangeSale) {
            return res.status(400).send({
                success: false,
                message: "Exchange-linked sales cannot be edited here. Please edit from the All Exchanges page."
            });
        }

        // 3. Detect embedded or live return / damage records
        const hasEmbeddedReturns =
            String(sale.returnStatus || 'none').toLowerCase() !== 'none' ||
            (Array.isArray(sale.returns) && sale.returns.length > 0) ||
            Number(sale.refundAmount) > 0 ||
            Number(sale.cashRefunded) > 0 ||
            (Array.isArray(sale.items) && sale.items.some((it) => Number(it?.returnedQuantity) > 0));

        const [linkedReturnDoc, linkedDamagedDoc] = await Promise.all([
            returnCollection.findOne(
                { $or: [{ saleId: sale._id }, { saleIdStr: sale._id.toString() }] },
                { projection: { _id: 1, returnNo: 1 } }
            ),
            damagedItemCollection.findOne(
                { $or: [{ saleId: sale._id }, { saleIdStr: sale._id.toString() }] },
                { projection: { _id: 1 } }
            )
        ]);

        const hasReturns = Boolean(hasEmbeddedReturns || linkedReturnDoc || linkedDamagedDoc);
        const body = req.body || {};
        const now = new Date();

        // Always-editable customer & note fields
        const nextCustomer = {
            ...(sale.customer || {}),
            name: String(body.customer?.name ?? sale.customer?.name ?? '').trim() || 'Walk-In Customer',
            phone: String(body.customer?.phone ?? sale.customer?.phone ?? '').trim(),
            address: String(body.customer?.address ?? sale.customer?.address ?? '').trim()
        };
        const nextNote = body.note !== undefined ? String(body.note || '').trim() : (sale.note || '');

        const origItems = Array.isArray(sale.items) ? sale.items : [];
        if (body.items !== undefined) {
            if (!Array.isArray(body.items) || body.items.length !== origItems.length) {
                return res.status(400).send({
                    success: false,
                    message: "Item count cannot be changed when editing a sale."
                });
            }
        }

        const origDateObj = sale.saleDate instanceof Date
            ? sale.saleDate
            : new Date(sale.saleDate || sale.createdAt || now);
        const safeOrigDateObj = Number.isNaN(origDateObj.getTime()) ? now : origDateObj;
        const origDhakaDateStr = getDhakaDateStr(safeOrigDateObj);

        // 4. Restricted metadata-only update path when sale already has returns
        if (hasReturns) {
            const origPriceType = sale.priceType || origItems[0]?.priceType || 'mrp';
            const origDiscountType = sale.discountType === 'percent' ? 'percent' : 'flat';
            const origDiscountValue = round2(Number(sale.discountValue) || 0);
            const origDeliveryFee = round2(Number(sale.deliveryFee) || 0);
            const origPaidAmount = round2(Number(sale.paidAmount) || 0);
            const origPaymentMethod = String(sale.paymentMethod || 'Cash').trim();

            if (body.priceType !== undefined && String(body.priceType) !== String(origPriceType)) {
                return res.status(400).send({
                    success: false,
                    message: "Cannot change price tier on a sale with processed returns."
                });
            }
            if (body.saleDate !== undefined && String(body.saleDate).trim() && String(body.saleDate).trim() !== origDhakaDateStr) {
                return res.status(400).send({
                    success: false,
                    message: "Cannot change sale date on a sale with processed returns."
                });
            }
            if (body.discountType !== undefined && String(body.discountType) !== origDiscountType) {
                return res.status(400).send({
                    success: false,
                    message: "Cannot change discount on a sale with processed returns."
                });
            }
            if (body.discountValue !== undefined && round2(Number(body.discountValue) || 0) !== origDiscountValue) {
                return res.status(400).send({
                    success: false,
                    message: "Cannot change discount value on a sale with processed returns."
                });
            }
            if (body.deliveryFee !== undefined && round2(Number(body.deliveryFee) || 0) !== origDeliveryFee) {
                return res.status(400).send({
                    success: false,
                    message: "Cannot change delivery fee on a sale with processed returns."
                });
            }
            if (body.paidAmount !== undefined && round2(Number(body.paidAmount) || 0) !== origPaidAmount) {
                return res.status(400).send({
                    success: false,
                    message: "Cannot change paid amount on a sale with processed returns."
                });
            }
            if (
                body.paymentMethod !== undefined &&
                String(body.paymentMethod).trim().toLowerCase() !== origPaymentMethod.toLowerCase()
            ) {
                return res.status(400).send({
                    success: false,
                    message: "Cannot change payment method on a sale with processed returns."
                });
            }

            const updatedItems = origItems.map((origItem, idx) => {
                const reqItem = Array.isArray(body.items) ? body.items[idx] : null;
                if (reqItem && reqItem.unitPrice !== undefined) {
                    const parsedUnit = Number(reqItem.unitPrice);
                    const origUnit = round2(
                        origItem.unitPrice !== undefined && origItem.unitPrice !== null
                            ? Number(origItem.unitPrice) || 0
                            : (Number(origItem.total) || 0) / Math.max(1, Number(origItem.quantity) || 1)
                    );
                    if (!Number.isFinite(parsedUnit) || round2(parsedUnit) !== origUnit) {
                        throw Object.assign(
                            new Error("Cannot change item unit prices on a sale with processed returns."),
                            { statusCode: 400 }
                        );
                    }
                }
                const rawWarranty = reqItem?.warranty !== undefined ? Number(reqItem.warranty) : Number(origItem.warranty || 0);
                if (!Number.isFinite(rawWarranty) || rawWarranty < 0) {
                    throw Object.assign(
                        new Error(`Invalid warranty value for "${origItem.name || `Item #${idx + 1}`}".`),
                        { statusCode: 400 }
                    );
                }
                return {
                    ...origItem,
                    warranty: Math.max(0, Math.round(rawWarranty))
                };
            });

            const updateResult = await salesCollection.findOneAndUpdate(
                { _id: sale._id },
                {
                    $set: {
                        customer: nextCustomer,
                        note: nextNote,
                        items: updatedItems,
                        updatedAt: now
                    }
                },
                { returnDocument: 'after' }
            );
            const updatedSale = updateResult && (updateResult._id ? updateResult : updateResult.value);

            return res.send({
                success: true,
                message: `Sale ${sale.invoiceNo || ''} details updated successfully`,
                sale: updatedSale
            });
        }

        // 5. Full edit path (no returns)
        const nextPriceType = body.priceType === 'retailPrice'
            ? 'retailPrice'
            : (body.priceType === 'mrp' ? 'mrp' : (sale.priceType || 'mrp'));

        const nextItems = origItems.map((origItem, idx) => {
            const reqItem = Array.isArray(body.items) ? body.items[idx] : null;
            const qty = Math.max(1, Number(origItem.quantity) || 1);
            const rawUnitPrice = reqItem?.unitPrice !== undefined
                ? Number(reqItem.unitPrice)
                : (origItem.unitPrice !== undefined && origItem.unitPrice !== null
                    ? Number(origItem.unitPrice)
                    : round2((Number(origItem.total) || 0) / qty));

            if (!Number.isFinite(rawUnitPrice) || rawUnitPrice < 0) {
                throw Object.assign(
                    new Error(`Invalid unit price for "${origItem.name || `Item #${idx + 1}`}".`),
                    { statusCode: 400 }
                );
            }

            const rawWarranty = reqItem?.warranty !== undefined
                ? Number(reqItem.warranty)
                : Number(origItem.warranty || 0);
            if (!Number.isFinite(rawWarranty) || rawWarranty < 0) {
                throw Object.assign(
                    new Error(`Invalid warranty value for "${origItem.name || `Item #${idx + 1}`}".`),
                    { statusCode: 400 }
                );
            }

            const nextUnitPrice = round2(rawUnitPrice);
            return {
                ...origItem,
                priceType: nextPriceType,
                unitPrice: nextUnitPrice,
                total: round2(nextUnitPrice * qty),
                warranty: Math.max(0, Math.round(rawWarranty))
            };
        });

        const nextSubtotal = round2(
            nextItems.reduce((sum, it) => sum + (Number(it.total) || 0), 0)
        );
        const nextDiscountType = body.discountType === 'percent'
            ? 'percent'
            : (body.discountType === 'flat' ? 'flat' : (sale.discountType || 'flat'));

        const rawDiscountVal = body.discountValue !== undefined
            ? Number(body.discountValue)
            : Number(sale.discountValue || 0);
        if (!Number.isFinite(rawDiscountVal) || rawDiscountVal < 0) {
            return res.status(400).send({ success: false, message: "Discount value must be 0 or greater." });
        }
        const nextDiscountValue = round2(rawDiscountVal);
        const nextDiscountAmount = round2(
            nextDiscountType === 'percent'
                ? Math.min(nextSubtotal, (nextSubtotal * Math.min(100, nextDiscountValue)) / 100)
                : Math.min(nextSubtotal, nextDiscountValue)
        );

        const rawDeliveryFee = body.deliveryFee !== undefined
            ? Number(body.deliveryFee)
            : Number(sale.deliveryFee || 0);
        if (!Number.isFinite(rawDeliveryFee) || rawDeliveryFee < 0) {
            return res.status(400).send({ success: false, message: "Delivery fee must be 0 or greater." });
        }
        const nextDeliveryFee = round2(rawDeliveryFee);
        const nextTotalPayable = round2(Math.max(0, nextSubtotal - nextDiscountAmount + nextDeliveryFee));

        const rawPaidAmount = body.paidAmount !== undefined
            ? Number(body.paidAmount)
            : Number(sale.paidAmount || 0);
        if (!Number.isFinite(rawPaidAmount) || rawPaidAmount < 0) {
            return res.status(400).send({ success: false, message: "Paid amount must be 0 or greater." });
        }
        const nextPaidAmount = round2(rawPaidAmount);
        if (nextPaidAmount > nextTotalPayable) {
            return res.status(400).send({
                success: false,
                message: `Paid amount (৳${nextPaidAmount.toLocaleString()}) cannot exceed total payable (৳${nextTotalPayable.toLocaleString()}).`
            });
        }

        const nextDueAmount = round2(Math.max(0, nextTotalPayable - nextPaidAmount));
        const nextChangeDue = 0;
        const nextPaymentStatus = nextDueAmount === 0 ? 'paid' : (nextPaidAmount > 0 ? 'partial' : 'due');

        const ALLOWED_METHODS = ["Cash", "bKash", "Nagad", "Card", "Rocket", "Bank Transfer", "Others"];
        const requestedMethod = String(body.paymentMethod ?? sale.paymentMethod ?? 'Cash').trim();
        const matchedMethod = ALLOWED_METHODS.find((m) => m.toLowerCase() === requestedMethod.toLowerCase());
        const nextPaymentMethod = matchedMethod || sale.paymentMethod || 'Cash';

        // Sale Date (Asia/Dhaka timezone-safe BSON Date; preserve original timestamp if calendar date unchanged)
        let nextSaleDate = safeOrigDateObj;
        let dateChanged = false;

        if (body.saleDate !== undefined && String(body.saleDate).trim() !== '') {
            const submittedDateStr = String(body.saleDate).trim();
            if (!isValidDateOnly(submittedDateStr)) {
                return res.status(400).send({ success: false, message: "Invalid sale date format (expected valid YYYY-MM-DD)." });
            }
            if (submittedDateStr !== origDhakaDateStr) {
                nextSaleDate = resolveDhakaBusinessDate(submittedDateStr, safeOrigDateObj);
                dateChanged = true;
            }
        }

        // Reconcile payments[] so Overview (cashInByDate & dueRecovery) and Sales Report (netCollection) stay exact
        const existingPayments = Array.isArray(sale.payments) ? sale.payments : [];
        const dueEntries = [];
        const initialEntries = [];
        for (const p of existingPayments) {
            if (!p || p.method === 'Exchange') continue;
            if (p.type === 'due_collection' || (p.remainingDue !== undefined && p.remainingDue !== null)) {
                dueEntries.push({ ...p });
            } else {
                initialEntries.push({ ...p });
            }
        }

        let nextPayments = [];
        const initialDate = dateChanged
            ? nextSaleDate
            : (initialEntries[0]?.date ? new Date(initialEntries[0].date) : nextSaleDate);

        if (dueEntries.length === 0) {
            if (nextPaidAmount > 0) {
                nextPayments = [
                    {
                        paymentId: initialEntries[0]?.paymentId || generatePaymentId(),
                        method: nextPaymentMethod,
                        amount: nextPaidAmount,
                        date: Number.isNaN(initialDate.getTime()) ? nextSaleDate : initialDate,
                        note: initialEntries[0]?.note || 'Payment upon sale'
                    }
                ];
            }
        } else {
            const dueTotal = round2(dueEntries.reduce((s, p) => s + (Number(p.amount) || 0), 0));
            if (nextPaidAmount >= dueTotal) {
                const initAmt = round2(nextPaidAmount - dueTotal);
                const initList = initAmt > 0
                    ? [
                        {
                            paymentId: initialEntries[0]?.paymentId || generatePaymentId(),
                            method: nextPaymentMethod,
                            amount: initAmt,
                            date: Number.isNaN(initialDate.getTime()) ? nextSaleDate : initialDate,
                            note: initialEntries[0]?.note || 'Payment upon sale'
                        }
                    ]
                    : [];

                let runningPaid = initAmt;
                const updatedDueEntries = dueEntries.map((entry) => {
                    const amt = round2(Number(entry.amount) || 0);
                    runningPaid = round2(runningPaid + amt);
                    return {
                        ...entry,
                        amount: amt,
                        remainingDue: round2(Math.max(0, nextTotalPayable - runningPaid))
                    };
                });
                nextPayments = [...initList, ...updatedDueEntries];
            } else {
                // Paid amount reduced below due collection entries: trim backwards from latest due entries
                let excessToTrim = round2(dueTotal - nextPaidAmount);
                const trimmedRev = [];
                for (let i = dueEntries.length - 1; i >= 0; i--) {
                    const entry = dueEntries[i];
                    const amt = round2(Number(entry.amount) || 0);
                    if (excessToTrim >= amt) {
                        excessToTrim = round2(excessToTrim - amt);
                    } else if (excessToTrim > 0) {
                        trimmedRev.push({ ...entry, amount: round2(amt - excessToTrim) });
                        excessToTrim = 0;
                    } else {
                        trimmedRev.push({ ...entry, amount: amt });
                    }
                }
                const keptDueEntries = trimmedRev.reverse();
                let runningPaid = 0;
                nextPayments = keptDueEntries.map((entry) => {
                    runningPaid = round2(runningPaid + entry.amount);
                    return {
                        ...entry,
                        remainingDue: round2(Math.max(0, nextTotalPayable - runningPaid))
                    };
                });
            }
        }

        // Recalculate profit preserving original batch COGS
        let effectiveTotalCost;
        if (sale.totalCost !== undefined && sale.totalCost !== null && Number.isFinite(Number(sale.totalCost))) {
            effectiveTotalCost = Math.round(Number(sale.totalCost));
        } else {
            const profitMeta = await enrichSalesWithProfit(
                [{ ...sale, items: nextItems }],
                productCollection,
                purchaseCollection
            );
            effectiveTotalCost = Math.round(Number(profitMeta.totalCost) || 0);
        }
        const netRevenue = Math.round(Math.max(0, nextTotalPayable - nextDeliveryFee));
        const nextGrossProfit = Math.round(netRevenue - effectiveTotalCost);

        const updateResult = await salesCollection.findOneAndUpdate(
            { _id: sale._id },
            {
                $set: {
                    customer: nextCustomer,
                    note: nextNote,
                    priceType: nextPriceType,
                    items: nextItems,
                    subtotal: nextSubtotal,
                    discountType: nextDiscountType,
                    discountValue: nextDiscountValue,
                    discountAmount: nextDiscountAmount,
                    deliveryFee: nextDeliveryFee,
                    totalPayable: nextTotalPayable,
                    paymentMethod: nextPaymentMethod,
                    paidAmount: nextPaidAmount,
                    dueAmount: nextDueAmount,
                    changeDue: nextChangeDue,
                    paymentStatus: nextPaymentStatus,
                    payments: nextPayments,
                    totalCost: effectiveTotalCost,
                    grossProfit: nextGrossProfit,
                    saleDate: nextSaleDate,
                    updatedAt: now
                }
            },
            { returnDocument: 'after' }
        );
        const updatedSale = updateResult && (updateResult._id ? updateResult : updateResult.value);

        res.send({
            success: true,
            message: `Sale ${sale.invoiceNo || ''} updated successfully`,
            sale: updatedSale
        });
    } catch (err) {
        if (err?.statusCode === 400) {
            return res.status(400).send({ success: false, message: err.message });
        }
        console.error("Error updating sale:", err);
        res.status(500).send({ success: false, message: "Failed to update sale" });
    }
};

module.exports = {
    getSalesReport,
    getSaleById,
    getAllSales,
    createSale,
    collectSaleDue,
    returnSale,
    deleteSale,
    updateSale
};
