const { ObjectId } = require('mongodb');
const crypto = require('crypto');
const { getCollections } = require('../../config/db');
const { deductBatchCost, getBatchFallbackUnitCost } = require('../../utils/batchCost');

const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

function generatePaymentId() {
    const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    let code = '';
    for (let i = 0; i < 5; i++) {
        code += chars[crypto.randomInt(0, chars.length)];
    }
    return `PAY-${code}`;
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

    const resolveItemCost = (item) => {
        const origQty = Math.max(1, Number(item?.quantity) || 1);
        const returnedQty = Math.max(0, Number(item?.returnedQuantity) || 0);
        const effectiveQty = Math.max(0, origQty - returnedQty);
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
        const saleCost = Math.round(items.reduce((sum, it) => sum + resolveItemCost(it), 0));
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

        // 1. Date range filter on createdAt / saleDate
        if (startDate || endDate) {
            hasActiveFilters = true;
            const dateQuery = {};
            const isoQuery = {};
            if (startDate) {
                const s = new Date(startDate);
                s.setHours(0, 0, 0, 0);
                dateQuery.$gte = s;
                isoQuery.$gte = s.toISOString();
            }
            if (endDate) {
                const e = new Date(endDate);
                e.setHours(23, 59, 59, 999);
                dateQuery.$lte = e;
                isoQuery.$lte = e.toISOString();
            }
            andConditions.push({
                $or: [
                    { createdAt: dateQuery },
                    { saleDate: isoQuery }
                ]
            });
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

        const allowedSortFields = ['createdAt', 'totalPayable', 'paidAmount', 'dueAmount', 'totalCartItems'];
        const sortField = allowedSortFields.includes(sortBy) ? sortBy : 'createdAt';
        const sortDirection = sortOrder === 'asc' ? 1 : -1;

        // High-performance aggregation pipeline with $facet
        const pipeline = [
            { $match: matchQuery },
            {
                $facet: {
                    summary: [
                        {
                            $group: {
                                _id: null,
                                totalRevenue: { $sum: { $ifNull: ["$totalPayable", 0] } },
                                totalCollection: { $sum: { $ifNull: ["$paidAmount", 0] } },
                                totalDue: { $sum: { $ifNull: ["$dueAmount", 0] } },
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
                                totalCost: 1,
                                grossProfit: 1,
                                items: { $ifNull: ["$items", []] }
                            }
                        }
                    ]
                }
            }
        ];

        // Overall lifetime summary (unfiltered stats) for baseline/comparison
        const overallPipeline = [
            {
                $group: {
                    _id: null,
                    totalRevenue: { $sum: { $ifNull: ["$totalPayable", 0] } },
                    totalCollection: { $sum: { $ifNull: ["$paidAmount", 0] } },
                    totalDue: { $sum: { $ifNull: ["$dueAmount", 0] } },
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
                                totalCost: 1,
                                grossProfit: 1,
                                items: 1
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
    const { salesCollection, productCollection, purchaseCollection } = getCollections();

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

        const [{ totalCost, totalProfit }, fetchedProducts, linkedExchangeDoc, customerAgg] = await Promise.all([
            enrichSalesWithProfit([sale], productCollection, purchaseCollection),
            productsPromise,
            linkedExchangePromise,
            customerSummaryPromise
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
            linkedExchange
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
        saleData.invoiceNo = saleData.invoiceNo || generateInvoiceNo();
        saleData.createdAt = new Date();
        saleData.updatedAt = new Date();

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
                        date: new Date(),
                        note: `Exchange credit from ${saleData.exchangeDevice?.productName || 'old device'}`
                    },
                    ...(saleData.cashPaid > 0 ? [{
                        paymentId: generatePaymentId(),
                        method: saleData.paymentMethod || "Cash",
                        amount: saleData.cashPaid,
                        date: new Date(),
                        note: "Initial pay-in cash"
                    }] : [])
                ];
            } else if (paidAmount > 0) {
                saleData.payments = [
                    {
                        paymentId: generatePaymentId(),
                        method: saleData.paymentMethod || "Cash",
                        amount: paidAmount,
                        date: new Date(),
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

module.exports = {
    getSalesReport,
    getSaleById,
    getAllSales,
    createSale,
    collectSaleDue
};
