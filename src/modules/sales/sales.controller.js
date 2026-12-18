const { ObjectId } = require('mongodb');
const crypto = require('crypto');
const { getCollections } = require('../../config/db');

const getSalesReport = async (req, res) => {
    const { salesCollection } = getCollections();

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
            andConditions.push({ paymentStatus: paymentStatus.toLowerCase() });
        }

        // 4. Payment Method filter
        if (paymentMethod && paymentMethod !== 'all') {
            hasActiveFilters = true;
            andConditions.push({ paymentMethod: new RegExp(`^${paymentMethod}$`, 'i') });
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

        const [facetResult, overallResult] = await Promise.all([
            salesCollection.aggregate(pipeline).toArray(),
            salesCollection.aggregate(overallPipeline).toArray()
        ]);

        const facetData = facetResult[0] || { summary: [], sales: [] };
        const defaultSummary = {
            totalRevenue: 0,
            totalCollection: 0,
            totalDue: 0,
            totalSubtotal: 0,
            totalDiscount: 0,
            totalDeliveryFee: 0,
            totalItemsSold: 0,
            totalOrders: 0
        };

        const filteredStats = facetData.summary[0] || defaultSummary;
        const overallStats = overallResult[0] || defaultSummary;

        const totalOrdersCount = filteredStats.totalOrders;
        const totalPages = Math.ceil(totalOrdersCount / limitNum) || 1;

        res.send({
            success: true,
            sales: facetData.sales,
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
    const { salesCollection } = getCollections();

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
        res.send(sale);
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
        saleData.tradeInCredit = Number(saleData.tradeInCredit) || 0;
        saleData.cashPaid = Number(saleData.cashPaid) || 0;
        saleData.shopPayout = Number(saleData.shopPayout) || 0;
        saleData.tradeInDevice = saleData.tradeInDevice || null;

        // 🌟 Multi-Payment & Due Normalization
        const totalPayable = Number(saleData.totalPayable) || 0;
        const paidAmount = saleData.paidAmount !== undefined ? Number(saleData.paidAmount) : totalPayable;
        const dueAmount = Math.max(0, totalPayable - paidAmount);
        saleData.paidAmount = paidAmount;
        saleData.dueAmount = dueAmount;
        saleData.paymentStatus = dueAmount === 0 ? "paid" : (paidAmount > 0 ? "partial" : "due");

        // Initialize payments array if not provided
        if (!Array.isArray(saleData.payments) || saleData.payments.length === 0) {
            if (isExchange && saleData.tradeInCredit > 0) {
                saleData.payments = [
                    {
                        paymentId: generatePaymentId(),
                        method: "Trade-In Credit",
                        amount: saleData.tradeInCredit,
                        date: new Date(),
                        note: `Trade-in credit from ${saleData.tradeInDevice?.productName || 'old device'}`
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
                let deductedBatchCost = 0;
                let fallbackUnitCost = 0;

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
                    fallbackUnitCost = Number(firstPositiveBatch?.purchasePrice ?? variant.purchasePrice ?? 0) || 0;

                    // A. Deduct total quantity
                    const newQuantity = Math.max(0, (Number(variant.quantity) || 0) - soldQty);

                    // B. Deduct from FIFO batches
                    let qtyToDeduct = soldQty;
                    const updatedBatches = (variant.batches || []).map((batch) => {
                        if (qtyToDeduct <= 0) return batch;
                        const available = Number(batch.remainingQuantity) || 0;
                        if (available <= 0) return batch;

                        const deducted = Math.min(available, qtyToDeduct);
                        qtyToDeduct -= deducted;
                        deductedQty += deducted;
                        deductedBatchCost += deducted * (Number(batch.purchasePrice) || 0);
                        const newRemaining = available - deducted;

                        let batchImeis = batch.imeis;
                        if (Array.isArray(batchImeis) && soldImeiSet.size > 0) {
                            batchImeis = batchImeis.filter((bi) => {
                                const im1 = typeof bi === 'object' ? (bi.imei1 || '') : String(bi || '');
                                const im2 = typeof bi === 'object' ? (bi.imei2 || '') : '';
                                return (!im1 || !soldImeiSet.has(im1.trim().toLowerCase())) &&
                                    (!im2 || !soldImeiSet.has(im2.trim().toLowerCase()));
                            });
                        }

                        return {
                            ...batch,
                            remainingQuantity: newRemaining,
                            ...(batchImeis !== undefined ? { imeis: batchImeis } : {})
                        };
                    });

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
                let totalItemCost = deductedBatchCost + remainingUnbatchedQty * fallbackUnitCost;
                if (product.isExchange && product.exchangeNo) {
                    totalItemCost += (exchangeRepairCostMap.get(product.exchangeNo) || 0) * soldQty;
                }
                soldItem.totalCost = Math.round(totalItemCost * 100) / 100;
                soldItem.costPrice = Math.round((totalItemCost / soldQty) * 100) / 100;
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
            saleData.items.reduce((sum, it) => sum + (Number(it.totalCost) || 0), 0) * 100
        ) / 100;
        const netSaleRevenue = Math.max(
            0,
            (Number(saleData.totalPayable) || 0) -
                (Number(saleData.deliveryFee) || 0) -
                (Number(saleData.refundAmount) || 0)
        );
        saleData.totalCost = saleTotalCost;
        saleData.grossProfit = Math.round((netSaleRevenue - saleTotalCost) * 100) / 100;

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

module.exports = {
    getSalesReport,
    getSaleById,
    getAllSales,
    createSale
};
