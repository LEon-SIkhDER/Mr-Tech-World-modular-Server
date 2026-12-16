const { ObjectId } = require('mongodb');
const crypto = require('crypto');
const { getCollections } = require('../../config/db');
const { generateVariantId } = require('../../utils/idGenerators');

// Shared exchange base matcher & enrichment pipeline (joins linked outbound sale & live inbound product)
const baseExchangeMatch = {
    $or: [
        { isExchange: true },
        { purchaseType: "exchange" }
    ]
};

const toSafeNumber = (expr) => ({
    $convert: { input: expr, to: "double", onError: 0, onNull: 0 }
});

const safeArray = (expr) => ({
    $cond: [{ $isArray: expr }, expr, []]
});

const safeFirstString = (arrExpr) => ({
    $cond: [
        { $isArray: arrExpr },
        { $ifNull: [{ $arrayElemAt: [arrExpr, 0] }, ""] },
        ""
    ]
});

function buildExchangeEnrichmentStages({ includeFullRelations = false } = {}) {
    return [
        // 1. Lookup linked outbound sale (Options 1, 2, 3)
        {
            $lookup: {
                from: "sales",
                let: {
                    exId: "$_id",
                    exIdStr: { $toString: "$_id" },
                    exNo: { $ifNull: ["$exchangeNo", ""] }
                },
                pipeline: [
                    {
                        $match: {
                            $expr: {
                                $or: [
                                    { $eq: ["$exchangeId", "$$exId"] },
                                    { $eq: ["$exchangeId", "$$exIdStr"] },
                                    {
                                        $and: [
                                            { $ne: ["$$exNo", ""] },
                                            { $eq: ["$exchangeNo", "$$exNo"] }
                                        ]
                                    }
                                ]
                            }
                        }
                    },
                    { $limit: 1 },
                    ...(includeFullRelations ? [] : [{
                        $project: {
                            _id: 1,
                            invoiceNo: 1,
                            items: 1,
                            subtotal: 1,
                            discountType: 1,
                            discountValue: 1,
                            discountAmount: 1,
                            totalPayable: 1,
                            tradeInCredit: 1,
                            cashPaid: 1,
                            shopPayout: 1,
                            paymentMethod: 1,
                            payments: 1,
                            paidAmount: 1,
                            dueAmount: 1,
                            paymentStatus: 1,
                            orderStatus: 1,
                            returnStatus: 1,
                            refundAmount: 1,
                            saleDate: 1,
                            createdAt: 1
                        }
                    }])
                ],
                as: "_linkedSaleDocs"
            }
        },
        // 2. Lookup live inbound trade-in product (for current status, stock, brand, model, thumbnail)
        {
            $lookup: {
                from: "products",
                let: {
                    pId: { $ifNull: ["$productId", null] },
                    pIdStr: {
                        $convert: { input: "$productId", to: "string", onError: "", onNull: "" }
                    }
                },
                pipeline: [
                    {
                        $match: {
                            $expr: {
                                $and: [
                                    { $ne: ["$$pId", null] },
                                    {
                                        $or: [
                                            { $eq: ["$_id", "$$pId"] },
                                            {
                                                $and: [
                                                    { $ne: ["$$pIdStr", ""] },
                                                    { $eq: [{ $toString: "$_id" }, "$$pIdStr"] }
                                                ]
                                            }
                                        ]
                                    }
                                ]
                            }
                        }
                    },
                    { $limit: 1 },
                    ...(includeFullRelations ? [
                        {
                            $lookup: {
                                from: "categories",
                                let: {
                                    catId: { $ifNull: ["$category", null] },
                                    catIdStr: {
                                        $convert: { input: "$category", to: "string", onError: "", onNull: "" }
                                    }
                                },
                                pipeline: [
                                    {
                                        $match: {
                                            $expr: {
                                                $and: [
                                                    { $ne: ["$$catId", null] },
                                                    {
                                                        $or: [
                                                            { $eq: ["$_id", "$$catId"] },
                                                            {
                                                                $and: [
                                                                    { $ne: ["$$catIdStr", ""] },
                                                                    { $eq: [{ $toString: "$_id" }, "$$catIdStr"] }
                                                                ]
                                                            },
                                                            { $eq: ["$name", "$$catId"] }
                                                        ]
                                                    }
                                                ]
                                            }
                                        }
                                    },
                                    { $limit: 1 },
                                    { $project: { _id: 1, name: 1 } }
                                ],
                                as: "_catDocs"
                            }
                        },
                        {
                            $addFields: {
                                categoryName: { $ifNull: [{ $arrayElemAt: ["$_catDocs.name", 0] }, "Uncategorized"] }
                            }
                        },
                        { $project: { _catDocs: 0 } }
                    ] : [{
                        $project: {
                            _id: 1,
                            name: 1,
                            brand: 1,
                            model: 1,
                            category: 1,
                            status: 1,
                            quantity: 1,
                            image: 1,
                            images: 1,
                            variants: {
                                $map: {
                                    input: safeArray("$variants"),
                                    as: "v",
                                    in: {
                                        variantId: "$$v.variantId",
                                        title: "$$v.title",
                                        barcode: "$$v.barcode",
                                        purchasePrice: "$$v.purchasePrice",
                                        retailPrice: "$$v.retailPrice",
                                        mrp: "$$v.mrp",
                                        quantity: "$$v.quantity",
                                        batteryHealth: "$$v.batteryHealth",
                                        physicalGrade: "$$v.physicalGrade"
                                    }
                                }
                            }
                        }
                    }])
                ],
                as: "_inboundProductDocs"
            }
        },
        // 3. Unpack joined documents & primary entries
        {
            $addFields: {
                _sale: { $arrayElemAt: ["$_linkedSaleDocs", 0] },
                _inboundProd: { $arrayElemAt: ["$_inboundProductDocs", 0] },
                _firstVariant: { $arrayElemAt: [safeArray("$variants"), 0] },
                _targetProd: { $ifNull: ["$exchangeDetails.targetProduct", null] },
                _settlement: { $ifNull: ["$exchangeDetails.settlementSummary", null] }
            }
        },
        {
            $addFields: {
                _firstProdVariant: { $arrayElemAt: [safeArray("$_inboundProd.variants"), 0] },
                _firstImei: { $arrayElemAt: [safeArray("$_firstVariant.imeis"), 0] },
                _saleFirstItem: { $arrayElemAt: [safeArray("$_sale.items"), 0] },
                _inboundStock: {
                    $cond: [
                        { $ne: [{ $ifNull: ["$_inboundProd", null] }, null] },
                        {
                            $cond: [
                                { $gt: [{ $size: safeArray("$_inboundProd.variants") }, 0] },
                                {
                                    $reduce: {
                                        input: safeArray("$_inboundProd.variants"),
                                        initialValue: 0,
                                        in: { $add: ["$$value", toSafeNumber("$$this.quantity")] }
                                    }
                                },
                                toSafeNumber("$_inboundProd.quantity")
                            ]
                        },
                        0
                    ]
                }
            }
        },
        // 4. Normalize Customer KYC, Inbound Phone, Outbound Store Device, & Financials
        {
            $addFields: {
                customerName: {
                    $ifNull: [
                        "$supplier.name",
                        {
                            $ifNull: [
                                "$supplierName",
                                {
                                    $cond: [
                                        { $eq: [{ $type: "$supplier" }, "string"] },
                                        "$supplier",
                                        "Walk-In Customer"
                                    ]
                                }
                            ]
                        }
                    ]
                },
                customer: {
                    name: {
                        $ifNull: [
                            "$supplier.name",
                            {
                                $ifNull: [
                                    "$supplierName",
                                    {
                                        $cond: [
                                            { $eq: [{ $type: "$supplier" }, "string"] },
                                            "$supplier",
                                            "Walk-In Customer"
                                        ]
                                    }
                                ]
                            }
                        ]
                    },
                    phone: { $ifNull: ["$supplier.phone", ""] },
                    address: { $ifNull: ["$supplier.address", ""] },
                    nid: { $ifNull: ["$supplier.nid", ""] }
                },

                productBrand: { $ifNull: ["$_inboundProd.brand", ""] },
                productModel: { $ifNull: ["$_inboundProd.model", ""] },
                productCategory: { $ifNull: ["$_inboundProd.category", null] },
                ...(includeFullRelations ? {
                    productCategoryName: { $ifNull: ["$_inboundProd.categoryName", "Uncategorized"] }
                } : {}),
                productThumbnail: {
                    $ifNull: [
                        {
                            $arrayElemAt: [
                                {
                                    $filter: {
                                        input: [
                                            { $ifNull: ["$_inboundProd.image", ""] },
                                            safeFirstString("$_inboundProd.images.url"),
                                            safeFirstString("$_inboundProd.images"),
                                            safeFirstString("$exchangeDetails.phonePhotos.url")
                                        ],
                                        as: "u",
                                        cond: { $and: [{ $eq: [{ $type: "$$u" }, "string"] }, { $ne: ["$$u", ""] }] }
                                    }
                                },
                                0
                            ]
                        },
                        ""
                    ]
                },
                inboundVariantId: { $ifNull: ["$_firstVariant.variantId", ""] },
                inboundVariantTitle: { $ifNull: ["$_firstVariant.title", "Standard"] },
                inboundBarcode: { $ifNull: ["$_firstVariant.barcode", ""] },
                inboundImeis: safeArray("$_firstVariant.imeis"),
                inboundImei1: {
                    $cond: [
                        { $eq: [{ $type: "$_firstImei" }, "object"] },
                        { $ifNull: ["$_firstImei.imei1", ""] },
                        {
                            $cond: [
                                { $eq: [{ $type: "$_firstImei" }, "string"] },
                                "$_firstImei",
                                ""
                            ]
                        }
                    ]
                },
                inboundImei2: {
                    $cond: [
                        { $eq: [{ $type: "$_firstImei" }, "object"] },
                        { $ifNull: ["$_firstImei.imei2", ""] },
                        ""
                    ]
                },
                physicalGrade: {
                    $ifNull: [
                        "$exchangeDetails.physicalGrade",
                        { $ifNull: ["$_firstProdVariant.physicalGrade", "good"] }
                    ]
                },
                batteryHealth: {
                    $ifNull: [
                        "$exchangeDetails.batteryHealth",
                        { $ifNull: ["$_firstProdVariant.batteryHealth", null] }
                    ]
                },
                usedTime: { $ifNull: ["$exchangeDetails.usedTime", ""] },
                accessories: {
                    $ifNull: [
                        "$exchangeDetails.accessories",
                        { box: false, charger: false, memo: false }
                    ]
                },
                hasRepairHistory: { $eq: ["$exchangeDetails.hasRepairHistory", true] },
                repairHistoryDetails: { $ifNull: ["$exchangeDetails.repairHistoryDetails", ""] },
                hasDeviceIssues: { $eq: ["$exchangeDetails.hasDeviceIssues", true] },
                deviceIssuesDetails: { $ifNull: ["$exchangeDetails.deviceIssuesDetails", ""] },
                phonePhotos: safeArray("$exchangeDetails.phonePhotos"),

                productStatus: { $ifNull: ["$_inboundProd.status", null] },
                productStock: "$_inboundStock",
                deviceStatus: {
                    $cond: [
                        { $eq: [{ $ifNull: ["$_inboundProd", null] }, null] },
                        {
                            $cond: [
                                { $eq: ["$exchangeDetails.isPendingRepair", true] },
                                "pending_repair",
                                "removed"
                            ]
                        },
                        {
                            $switch: {
                                branches: [
                                    { case: { $eq: ["$_inboundProd.status", "pending_repair"] }, then: "pending_repair" },
                                    { case: { $eq: ["$_inboundProd.status", "deactive"] }, then: "deactive" },
                                    { case: { $eq: ["$_inboundProd.status", "sold"] }, then: "sold" },
                                    { case: { $lte: ["$_inboundStock", 0] }, then: "sold" }
                                ],
                                default: "active"
                            }
                        }
                    ]
                },
                isPendingRepair: {
                    $cond: [
                        { $ne: [{ $ifNull: ["$_inboundProd", null] }, null] },
                        { $eq: ["$_inboundProd.status", "pending_repair"] },
                        { $eq: ["$exchangeDetails.isPendingRepair", true] }
                    ]
                },

                hasStoreDevice: {
                    $or: [
                        { $ne: [{ $ifNull: ["$_sale", null] }, null] },
                        { $ne: [{ $ifNull: ["$_targetProd", null] }, null] }
                    ]
                },
                saleId: { $ifNull: ["$_sale._id", null] },
                saleInvoiceNo: { $ifNull: ["$_sale.invoiceNo", null] },
                targetProduct: {
                    $cond: [
                        {
                            $or: [
                                { $ne: [{ $ifNull: ["$_sale", null] }, null] },
                                { $ne: [{ $ifNull: ["$_targetProd", null] }, null] }
                            ]
                        },
                        {
                            productId: { $ifNull: ["$_saleFirstItem.productId", { $ifNull: ["$_targetProd.productId", null] }] },
                            variantId: { $ifNull: ["$_saleFirstItem.variantId", { $ifNull: ["$_targetProd.variantId", ""] }] },
                            name: { $ifNull: ["$_targetProd.name", { $ifNull: ["$_saleFirstItem.name", ""] }] },
                            brand: { $ifNull: ["$_targetProd.brand", { $ifNull: ["$_saleFirstItem.brand", ""] }] },
                            model: { $ifNull: ["$_targetProd.model", { $ifNull: ["$_saleFirstItem.model", ""] }] },
                            image: { $ifNull: ["$_targetProd.image", { $ifNull: ["$_saleFirstItem.image", ""] }] },
                            variantTitle: { $ifNull: ["$_targetProd.variantTitle", { $ifNull: ["$_saleFirstItem.variantTitle", "Standard"] }] },
                            barcode: { $ifNull: ["$_targetProd.barcode", { $ifNull: ["$_saleFirstItem.barcode", ""] }] },
                            mrp: toSafeNumber({ $ifNull: ["$_sale.subtotal", { $ifNull: ["$_targetProd.mrp", 0] }] }),
                            discountAmount: toSafeNumber({ $ifNull: ["$_sale.discountAmount", { $ifNull: ["$_targetProd.discountAmount", 0] }] }),
                            finalPrice: toSafeNumber({ $ifNull: ["$_sale.totalPayable", { $ifNull: ["$_targetProd.finalPrice", { $ifNull: ["$_targetProd.price", 0] }] }] }),
                            selectedImei: {
                                $ifNull: [
                                    { $arrayElemAt: [safeArray("$_saleFirstItem.imeis"), 0] },
                                    {
                                        $ifNull: [
                                            "$_targetProd.selectedImei",
                                            { $arrayElemAt: [safeArray("$_targetProd.imeis"), 0] }
                                        ]
                                    }
                                ]
                            },
                            imeis: {
                                $cond: [
                                    { $gt: [{ $size: safeArray("$_saleFirstItem.imeis") }, 0] },
                                    safeArray("$_saleFirstItem.imeis"),
                                    safeArray("$_targetProd.imeis")
                                ]
                            }
                        },
                        null
                    ]
                },

                tradeInValue: toSafeNumber({ $ifNull: ["$subtotal", { $ifNull: ["$_firstVariant.purchasePrice", 0] }] }),
                repairCost: toSafeNumber({ $ifNull: ["$extraCost", { $ifNull: ["$exchangeDetails.repairCost", 0] }] }),
                targetResalePrice: toSafeNumber({
                    $ifNull: [
                        "$_firstProdVariant.mrp",
                        { $ifNull: ["$_firstVariant.mrp", { $ifNull: ["$_firstVariant.retailPrice", 0] }] }
                    ]
                }),
                storeBasePrice: toSafeNumber({
                    $ifNull: [
                        "$_sale.subtotal",
                        { $ifNull: ["$_settlement.storeBasePrice", { $ifNull: ["$_targetProd.mrp", 0] }] }
                    ]
                }),
                storeDiscountAmount: toSafeNumber({
                    $ifNull: [
                        "$_sale.discountAmount",
                        { $ifNull: ["$_settlement.discountAmount", { $ifNull: ["$_targetProd.discountAmount", 0] }] }
                    ]
                }),
                storeFinalPrice: toSafeNumber({
                    $ifNull: [
                        "$_sale.totalPayable",
                        { $ifNull: ["$_settlement.targetPrice", { $ifNull: ["$_targetProd.finalPrice", { $ifNull: ["$_targetProd.price", 0] }] }] }
                    ]
                }),

                customerPaidAmount: {
                    $cond: [
                        { $gt: [{ $size: safeArray("$_sale.payments") }, 0] },
                        {
                            $reduce: {
                                input: safeArray("$_sale.payments"),
                                initialValue: 0,
                                in: {
                                    $cond: [
                                        { $ne: ["$$this.method", "Trade-In Credit"] },
                                        { $add: ["$$value", toSafeNumber("$$this.amount")] },
                                        "$$value"
                                    ]
                                }
                            }
                        },
                        toSafeNumber({ $ifNull: ["$_sale.cashPaid", 0] })
                    ]
                },
                shopPayoutAmount: {
                    $cond: [
                        { $gt: [{ $size: safeArray("$payments") }, 0] },
                        {
                            $reduce: {
                                input: safeArray("$payments"),
                                initialValue: 0,
                                in: {
                                    $cond: [
                                        { $ne: ["$$this.method", "Trade-In Credit"] },
                                        { $add: ["$$value", toSafeNumber("$$this.amount")] },
                                        "$$value"
                                    ]
                                }
                            }
                        },
                        toSafeNumber({ $ifNull: ["$_sale.shopPayout", 0] })
                    ]
                },

                customerDue: toSafeNumber({ $ifNull: ["$_sale.dueAmount", 0] }),
                shopDue: toSafeNumber({ $ifNull: ["$dueAmount", 0] }),
                purchasePaymentStatus: { $ifNull: ["$paymentStatus", "paid"] },
                salePaymentStatus: { $ifNull: ["$_sale.paymentStatus", null] },
                salePaymentMethod: { $ifNull: ["$_sale.paymentMethod", null] },
                salePayments: safeArray("$_sale.payments"),

                cashPaymentMethod: {
                    $ifNull: [
                        {
                            $arrayElemAt: [
                                {
                                    $map: {
                                        input: {
                                            $filter: {
                                                input: {
                                                    $concatArrays: [
                                                        safeArray("$payments"),
                                                        safeArray("$_sale.payments")
                                                    ]
                                                },
                                                as: "p",
                                                cond: {
                                                    $and: [
                                                        { $eq: [{ $type: "$$p.method" }, "string"] },
                                                        { $ne: ["$$p.method", ""] },
                                                        { $ne: ["$$p.method", "Trade-In Credit"] }
                                                    ]
                                                }
                                            }
                                        },
                                        as: "cp",
                                        in: "$$cp.method"
                                    }
                                },
                                0
                            ]
                        },
                        { $ifNull: ["$paymentMethod", "Trade-In Credit"] }
                    ]
                },
                ...(includeFullRelations ? {
                    inboundProduct: { $ifNull: ["$_inboundProd", null] },
                    linkedSale: { $ifNull: ["$_sale", null] }
                } : {})
            }
        },
        // 5. Derived investment, profit, net difference, option classification, & unified settlement status
        {
            $addFields: {
                totalInvestment: toSafeNumber({
                    $ifNull: ["$totalCost", { $add: ["$tradeInValue", "$repairCost"] }]
                }),
                netDifference: {
                    $cond: [
                        "$hasStoreDevice",
                        { $subtract: ["$storeFinalPrice", "$tradeInValue"] },
                        { $multiply: ["$tradeInValue", -1] }
                    ]
                },
                totalDue: { $add: ["$customerDue", "$shopDue"] }
            }
        },
        {
            $addFields: {
                expectedProfit: {
                    $cond: [
                        { $gt: ["$targetResalePrice", 0] },
                        { $subtract: ["$targetResalePrice", "$totalInvestment"] },
                        0
                    ]
                },
                optionId: {
                    $cond: [
                        {
                            $and: [
                                { $ne: [{ $ifNull: ["$_settlement", null] }, null] },
                                { $in: ["$exchangeDetails.optionId", [1, 2, 3, 4]] }
                            ]
                        },
                        "$exchangeDetails.optionId",
                        {
                            $cond: [
                                { $not: ["$hasStoreDevice"] },
                                4,
                                {
                                    $switch: {
                                        branches: [
                                            { case: { $eq: ["$netDifference", 0] }, then: 1 },
                                            { case: { $gt: ["$netDifference", 0] }, then: 2 }
                                        ],
                                        default: 3
                                    }
                                }
                            ]
                        }
                    ]
                },
                isSettled: { $lte: ["$totalDue", 0] },
                paymentStatus: {
                    $cond: [
                        { $lte: ["$totalDue", 0] },
                        "paid",
                        {
                            $cond: [
                                { $gt: ["$customerDue", 0] },
                                { $ifNull: ["$salePaymentStatus", "partial"] },
                                { $ifNull: ["$purchasePaymentStatus", "due"] }
                            ]
                        }
                    ]
                }
            }
        },
        {
            $addFields: {
                settlementStatus: "$paymentStatus",
                optionType: {
                    $switch: {
                        branches: [
                            { case: { $eq: ["$optionId", 1] }, then: "Exchange" },
                            { case: { $eq: ["$optionId", 2] }, then: "Pay-In" },
                            { case: { $eq: ["$optionId", 3] }, then: "Pay-Out" },
                            { case: { $eq: ["$optionId", 4] }, then: "Purchase" }
                        ],
                        default: { $ifNull: ["$exchangeDetails.optionType", "Exchange"] }
                    }
                },
                optionKey: {
                    $switch: {
                        branches: [
                            { case: { $eq: ["$optionId", 1] }, then: "EXCHANGE" },
                            { case: { $eq: ["$optionId", 2] }, then: "PAY_IN" },
                            { case: { $eq: ["$optionId", 3] }, then: "PAY_OUT" },
                            { case: { $eq: ["$optionId", 4] }, then: "PURCHASE" }
                        ],
                        default: "EXCHANGE"
                    }
                }
            }
        },
        // 6. Strip temporary internal helper fields
        {
            $project: {
                _linkedSaleDocs: 0,
                _inboundProductDocs: 0,
                _sale: 0,
                _inboundProd: 0,
                _firstVariant: 0,
                _firstProdVariant: 0,
                _firstImei: 0,
                _targetProd: 0,
                _saleFirstItem: 0,
                _settlement: 0,
                _inboundStock: 0
            }
        }
    ];
}

const getExchanges = async (req, res) => {
    const { purchaseCollection } = getCollections();

    try {
        const {
            search,
            q,
            startDate,
            endDate,
            optionType,
            type,
            optionId,
            paymentStatus,
            paymentMethod,
            physicalGrade,
            grade,
            deviceStatus,
            status,
            isPendingRepair,
            hasImei,
            hasDeviceIssues,
            minAmount,
            maxAmount,
            page,
            limit,
            sortBy,
            sortOrder,
            raw
        } = req.query;

        const enrichmentStages = buildExchangeEnrichmentStages({ includeFullRelations: false });

        // Support raw flat array if explicitly requested
        if (raw === "true") {
            const rawExchanges = await purchaseCollection.aggregate([
                { $match: baseExchangeMatch },
                { $sort: { createdAt: -1, _id: -1 } },
                ...enrichmentStages
            ]).toArray();
            return res.send(rawExchanges);
        }

        // Helper to parse YYYY-MM-DD in local time without UTC off-by-one drift
        const parseDateBoundary = (dateInput, isEnd) => {
            if (!dateInput || typeof dateInput !== "string") return null;
            const trimmed = dateInput.trim();
            if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
                const [y, m, d] = trimmed.split("-").map(Number);
                const dt = isEnd
                    ? new Date(y, m - 1, d, 23, 59, 59, 999)
                    : new Date(y, m - 1, d, 0, 0, 0, 0);
                return isNaN(dt.getTime()) ? null : { date: dt, str: trimmed };
            }
            const dt = new Date(trimmed);
            if (isNaN(dt.getTime())) return null;
            if (isEnd) dt.setHours(23, 59, 59, 999);
            else dt.setHours(0, 0, 0, 0);
            return { date: dt, str: trimmed.slice(0, 10) };
        };

        const preLookupConditions = [];
        const postEnrichConditions = [];
        let hasActiveFilters = false;

        // 1. Date range filter on purchaseDate / createdAt (applied before $lookup for speed)
        const parsedStart = parseDateBoundary(startDate, false);
        const parsedEnd = parseDateBoundary(endDate, true);
        if (parsedStart || parsedEnd) {
            hasActiveFilters = true;
            if (parsedStart && parsedEnd) {
                preLookupConditions.push({
                    $or: [
                        { purchaseDate: { $gte: parsedStart.str, $lte: parsedEnd.str } },
                        { purchaseDate: { $gte: parsedStart.date, $lte: parsedEnd.date } },
                        { createdAt: { $gte: parsedStart.date, $lte: parsedEnd.date } }
                    ]
                });
            } else if (parsedStart) {
                preLookupConditions.push({
                    $or: [
                        { purchaseDate: { $gte: parsedStart.str } },
                        { purchaseDate: { $gte: parsedStart.date } },
                        { createdAt: { $gte: parsedStart.date } }
                    ]
                });
            } else if (parsedEnd) {
                preLookupConditions.push({
                    $or: [
                        { purchaseDate: { $lte: parsedEnd.str } },
                        { purchaseDate: { $lte: parsedEnd.date } },
                        { createdAt: { $lte: parsedEnd.date } }
                    ]
                });
            }
        }

        // 2. Has IMEI filter (applied before $lookup)
        if (hasImei !== undefined && hasImei !== "" && hasImei !== "all") {
            hasActiveFilters = true;
            if (hasImei === "true" || hasImei === true) {
                preLookupConditions.push({ hasImei: true });
            } else if (hasImei === "false" || hasImei === false) {
                preLookupConditions.push({
                    $or: [{ hasImei: false }, { hasImei: { $exists: false } }]
                });
            }
        }

        // 3. Global search across exchangeNo, saleInvoiceNo, customer KYC, inbound & outbound phones, IMEIs, & paymentIds
        const searchTerm = (search || q || "").trim();
        if (searchTerm) {
            hasActiveFilters = true;
            const regex = new RegExp(searchTerm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
            postEnrichConditions.push({
                $or: [
                    { exchangeNo: regex },
                    { invoiceNo: regex },
                    { saleInvoiceNo: regex },
                    { productName: regex },
                    { productBrand: regex },
                    { productModel: regex },
                    { customerName: regex },
                    { "customer.phone": regex },
                    { "customer.nid": regex },
                    { "customer.address": regex },
                    { inboundVariantTitle: regex },
                    { inboundBarcode: regex },
                    { inboundImei1: regex },
                    { inboundImei2: regex },
                    { "variants.variantId": regex },
                    { "variants.barcode": regex },
                    { "variants.imeis.imei1": regex },
                    { "variants.imeis.imei2": regex },
                    { "targetProduct.name": regex },
                    { "targetProduct.brand": regex },
                    { "targetProduct.model": regex },
                    { "targetProduct.variantTitle": regex },
                    { "targetProduct.barcode": regex },
                    { "targetProduct.selectedImei.imei1": regex },
                    { "targetProduct.selectedImei.imei2": regex },
                    { "targetProduct.selectedImei": regex },
                    { "targetProduct.imeis.imei1": regex },
                    { "targetProduct.imeis.imei2": regex },
                    { "targetProduct.imeis": regex },
                    { cashPaymentMethod: regex },
                    { paymentMethod: regex },
                    { "payments.paymentId": regex },
                    { "salePayments.paymentId": regex }
                ]
            });
        }

        // 4. Exchange Option Type filter (1: Exchange, 2: Pay-In, 3: Pay-Out, 4: Purchase)
        const rawOption = String(optionId || optionType || type || "").trim().toLowerCase();
        if (rawOption && rawOption !== "all") {
            const optionMap = {
                "1": 1, "exchange": 1, "swap": 1,
                "2": 2, "pay-in": 2, "pay_in": 2, "payin": 2,
                "3": 3, "pay-out": 3, "pay_out": 3, "payout": 3,
                "4": 4, "purchase": 4, "buyback": 4
            };
            if (optionMap[rawOption] !== undefined) {
                hasActiveFilters = true;
                postEnrichConditions.push({ optionId: optionMap[rawOption] });
            }
        }

        // 5. Unified Settlement Payment Status filter (paid, partial, due, unsettled)
        const rawPayStatus = String(paymentStatus || "").trim().toLowerCase();
        if (rawPayStatus && rawPayStatus !== "all") {
            hasActiveFilters = true;
            if (rawPayStatus === "unsettled" || rawPayStatus === "unpaid") {
                postEnrichConditions.push({ totalDue: { $gt: 0 } });
            } else if (rawPayStatus === "settled") {
                postEnrichConditions.push({ paymentStatus: "paid" });
            } else {
                postEnrichConditions.push({ paymentStatus: rawPayStatus });
            }
        }

        // 6. Payment Method filter (Cash, bKash, Nagad, Card, Bank Transfer, Others, Trade-In Credit)
        const rawPayMethod = String(paymentMethod || "").trim();
        if (rawPayMethod && rawPayMethod.toLowerCase() !== "all") {
            hasActiveFilters = true;
            const exactMethodRegex = new RegExp(`^${rawPayMethod.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i");
            if (rawPayMethod.toLowerCase() === "trade-in credit") {
                postEnrichConditions.push({ cashPaymentMethod: exactMethodRegex });
            } else {
                postEnrichConditions.push({
                    $or: [
                        { cashPaymentMethod: exactMethodRegex },
                        { "payments.method": exactMethodRegex },
                        { "salePayments.method": exactMethodRegex }
                    ]
                });
            }
        }

        // 7. Physical Condition Grade filter (good, average, damaged, faulty)
        const rawGrade = String(physicalGrade || grade || "").trim().toLowerCase();
        if (rawGrade && rawGrade !== "all") {
            hasActiveFilters = true;
            postEnrichConditions.push({ physicalGrade: rawGrade });
        }

        // 8. Live Inbound Device Status filter (active, pending_repair, sold, deactive, removed)
        const rawDeviceStatus = String(deviceStatus || status || "").trim().toLowerCase();
        if (rawDeviceStatus && rawDeviceStatus !== "all") {
            hasActiveFilters = true;
            postEnrichConditions.push({ deviceStatus: rawDeviceStatus });
        }

        // 9. Pending Repair boolean filter
        if (isPendingRepair !== undefined && isPendingRepair !== "" && isPendingRepair !== "all") {
            hasActiveFilters = true;
            postEnrichConditions.push({ isPendingRepair: isPendingRepair === "true" || isPendingRepair === true });
        }

        // 10. Has Device Issues boolean filter
        if (hasDeviceIssues !== undefined && hasDeviceIssues !== "" && hasDeviceIssues !== "all") {
            hasActiveFilters = true;
            postEnrichConditions.push({ hasDeviceIssues: hasDeviceIssues === "true" || hasDeviceIssues === true });
        }

        // 11. Trade-In Valuation Amount Range filter
        if (minAmount !== undefined && minAmount !== "" && !isNaN(Number(minAmount))) {
            hasActiveFilters = true;
            postEnrichConditions.push({ tradeInValue: { $gte: Number(minAmount) } });
        }
        if (maxAmount !== undefined && maxAmount !== "" && !isNaN(Number(maxAmount))) {
            hasActiveFilters = true;
            postEnrichConditions.push({ tradeInValue: { $lte: Number(maxAmount) } });
        }

        // Pagination & Sorting setup
        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.max(1, Math.min(200, parseInt(limit, 10) || 10));
        const skipNum = (pageNum - 1) * limitNum;

        const allowedSortFields = [
            "createdAt",
            "purchaseDate",
            "tradeInValue",
            "totalInvestment",
            "totalCost",
            "storeFinalPrice",
            "targetResalePrice",
            "netDifference",
            "customerPaidAmount",
            "shopPayoutAmount",
            "totalDue",
            "customerDue",
            "shopDue",
            "exchangeNo",
            "productName",
            "customerName"
        ];
        const sortField = allowedSortFields.includes(sortBy) ? sortBy : "createdAt";
        const sortDirection = sortOrder === "asc" ? 1 : -1;

        const statsGroupStage = {
            $group: {
                _id: null,
                totalExchanges: { $sum: 1 },
                totalTradeInValue: { $sum: "$tradeInValue" },
                totalStoreDeviceValue: { $sum: "$storeFinalPrice" },
                totalRepairCost: { $sum: "$repairCost" },
                totalInvestment: { $sum: "$totalInvestment" },
                totalTargetResaleValue: { $sum: "$targetResalePrice" },
                totalCashIn: { $sum: "$customerPaidAmount" },
                totalCashOut: { $sum: "$shopPayoutAmount" },
                totalCustomerDue: { $sum: "$customerDue" },
                totalShopDue: { $sum: "$shopDue" },
                totalDue: { $sum: "$totalDue" },
                avgTradeInValue: { $avg: "$tradeInValue" },
                pendingRepairCount: {
                    $sum: { $cond: [{ $eq: ["$deviceStatus", "pending_repair"] }, 1, 0] }
                },
                activeStockCount: {
                    $sum: { $cond: [{ $eq: ["$deviceStatus", "active"] }, 1, 0] }
                },
                resoldCount: {
                    $sum: { $cond: [{ $eq: ["$deviceStatus", "sold"] }, 1, 0] }
                },
                exchangeCount: {
                    $sum: { $cond: [{ $eq: ["$optionId", 1] }, 1, 0] }
                },
                payInCount: {
                    $sum: { $cond: [{ $eq: ["$optionId", 2] }, 1, 0] }
                },
                payOutCount: {
                    $sum: { $cond: [{ $eq: ["$optionId", 3] }, 1, 0] }
                },
                purchaseCount: {
                    $sum: { $cond: [{ $eq: ["$optionId", 4] }, 1, 0] }
                }
            }
        };

        const statsProjectStage = {
            $project: {
                _id: 0,
                totalExchanges: 1,
                totalTradeInValue: { $round: ["$totalTradeInValue", 2] },
                totalStoreDeviceValue: { $round: ["$totalStoreDeviceValue", 2] },
                totalRepairCost: { $round: ["$totalRepairCost", 2] },
                totalInvestment: { $round: ["$totalInvestment", 2] },
                totalTargetResaleValue: { $round: ["$totalTargetResaleValue", 2] },
                totalCashIn: { $round: ["$totalCashIn", 2] },
                totalCashOut: { $round: ["$totalCashOut", 2] },
                netCashFlow: { $round: [{ $subtract: ["$totalCashIn", "$totalCashOut"] }, 2] },
                totalCustomerDue: { $round: ["$totalCustomerDue", 2] },
                totalShopDue: { $round: ["$totalShopDue", 2] },
                totalDue: { $round: ["$totalDue", 2] },
                avgTradeInValue: { $round: [{ $ifNull: ["$avgTradeInValue", 0] }, 2] },
                pendingRepairCount: 1,
                activeStockCount: 1,
                resoldCount: 1,
                optionCounts: {
                    exchange: "$exchangeCount",
                    payIn: "$payInCount",
                    payOut: "$payOutCount",
                    purchase: "$purchaseCount"
                }
            }
        };

        const initialMatch = preLookupConditions.length > 0
            ? { $and: [baseExchangeMatch, ...preLookupConditions] }
            : baseExchangeMatch;

        const postEnrichMatchStage = postEnrichConditions.length > 0
            ? [{ $match: { $and: postEnrichConditions } }]
            : [];

        // Filtered aggregation pipeline with $facet
        const pipeline = [
            { $match: initialMatch },
            ...enrichmentStages,
            ...postEnrichMatchStage,
            {
                $facet: {
                    summary: [statsGroupStage, statsProjectStage],
                    exchanges: [
                        { $sort: { [sortField]: sortDirection, _id: sortDirection } },
                        { $skip: skipNum },
                        { $limit: limitNum }
                    ]
                }
            }
        ];

        // Overall lifetime summary (unfiltered stats across all exchanges)
        const overallPipeline = [
            { $match: baseExchangeMatch },
            ...enrichmentStages,
            statsGroupStage,
            statsProjectStage
        ];

        const [facetResult, overallResult] = await Promise.all([
            purchaseCollection.aggregate(pipeline).toArray(),
            hasActiveFilters
                ? purchaseCollection.aggregate(overallPipeline).toArray()
                : Promise.resolve(null)
        ]);

        const facetData = facetResult[0] || { summary: [], exchanges: [] };
        const defaultSummary = {
            totalExchanges: 0,
            totalTradeInValue: 0,
            totalStoreDeviceValue: 0,
            totalRepairCost: 0,
            totalInvestment: 0,
            totalTargetResaleValue: 0,
            totalCashIn: 0,
            totalCashOut: 0,
            netCashFlow: 0,
            totalCustomerDue: 0,
            totalShopDue: 0,
            totalDue: 0,
            avgTradeInValue: 0,
            pendingRepairCount: 0,
            activeStockCount: 0,
            resoldCount: 0,
            optionCounts: {
                exchange: 0,
                payIn: 0,
                payOut: 0,
                purchase: 0
            }
        };

        const filteredStats = facetData.summary[0] || defaultSummary;
        const overallStats = hasActiveFilters
            ? (overallResult?.[0] || defaultSummary)
            : filteredStats;

        const totalCount = filteredStats.totalExchanges;
        const totalPages = Math.ceil(totalCount / limitNum) || 1;

        res.send({
            success: true,
            exchanges: facetData.exchanges,
            filteredStats,
            overallStats,
            pagination: {
                totalCount,
                totalPages,
                currentPage: pageNum,
                limit: limitNum,
                hasNextPage: pageNum < totalPages,
                hasPrevPage: pageNum > 1
            },
            isFiltered: hasActiveFilters
        });
    } catch (err) {
        console.error("Error fetching exchanges:", err);
        res.status(500).send({ message: "Failed to fetch exchanges", error: err.message });
    }
};

const getExchangeById = async (req, res) => {
    const { purchaseCollection, salesCollection } = getCollections();

    try {
        const { id } = req.params;
        const trimmedId = String(id || "").trim();
        if (!trimmedId) {
            return res.status(400).send({ message: "Exchange identifier is required" });
        }

        const orIdMatch = [{ exchangeNo: trimmedId }, { invoiceNo: trimmedId }];
        if (ObjectId.isValid(trimmedId)) {
            orIdMatch.push({ _id: new ObjectId(trimmedId) });
        }

        const fullEnrichmentStages = buildExchangeEnrichmentStages({ includeFullRelations: true });

        let results = await purchaseCollection.aggregate([
            { $match: { $and: [baseExchangeMatch, { $or: orIdMatch }] } },
            { $limit: 1 },
            ...fullEnrichmentStages
        ]).toArray();

        // Fallback: allow lookup by linked outbound sale invoiceNo (e.g. IN-XXXXX)
        if (!results || results.length === 0) {
            const linkedSale = await salesCollection.findOne(
                {
                    invoiceNo: trimmedId,
                    $or: [{ isExchange: true }, { saleType: "exchange" }]
                },
                { projection: { exchangeId: 1, exchangeNo: 1 } }
            );

            if (linkedSale) {
                const fallbackOr = [];
                if (linkedSale.exchangeId) {
                    if (ObjectId.isValid(linkedSale.exchangeId)) {
                        fallbackOr.push({ _id: new ObjectId(linkedSale.exchangeId) });
                    }
                    fallbackOr.push({ _id: linkedSale.exchangeId });
                }
                if (linkedSale.exchangeNo) {
                    fallbackOr.push({ exchangeNo: linkedSale.exchangeNo });
                }

                if (fallbackOr.length > 0) {
                    results = await purchaseCollection.aggregate([
                        { $match: { $and: [baseExchangeMatch, { $or: fallbackOr }] } },
                        { $limit: 1 },
                        ...fullEnrichmentStages
                    ]).toArray();
                }
            }
        }

        if (!results || results.length === 0) {
            return res.status(404).send({ message: "Exchange record not found" });
        }

        res.send(results[0]);
    } catch (err) {
        console.error("Error fetching exchange details:", err);
        res.status(500).send({ message: "Failed to fetch exchange details", error: err.message });
    }
};

const createExchange = async (req, res) => {
    const { productCollection, purchaseCollection, salesCollection } = getCollections();

    try {
        const data = req.body;
        if (!data || !data.productName || !data.productName.trim()) {
            return res.status(400).send({ message: "Customer trade-in device name is required." });
        }

        const now = new Date();
        const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

        // Helper: Generate unique Exchange ID: EX-XXXXX
        function generateExchangeNo() {
            let code = '';
            for (let i = 0; i < 5; i++) {
                code += chars[crypto.randomInt(0, chars.length)];
            }
            return `EX-${code}`;
        }

        // Helper: Generate Payment ID: PAY-XXXXX
        function generatePaymentId() {
            let code = '';
            for (let i = 0; i < 5; i++) {
                code += chars[crypto.randomInt(0, chars.length)];
            }
            return `PAY-${code}`;
        }

        // Helper: Generate Sale Invoice ID: IN-XXXXX
        function generateInvoiceNo() {
            let code = '';
            for (let i = 0; i < 5; i++) {
                code += chars[crypto.randomInt(0, chars.length)];
            }
            return `IN-${code}`;
        }

        // Ensure unique exchangeNo
        let exchangeNo = generateExchangeNo();
        while (await purchaseCollection.findOne({ exchangeNo }, { projection: { _id: 1 } })) {
            exchangeNo = generateExchangeNo();
        }

        // 1. Normalize Customer KYC as Supplier
        const customerName = (data.sellerName || "Walk-In Customer").trim();
        const customerPhone = (data.sellerNumber || "").trim();
        const customerAddress = (data.sellerAddress || "").trim();
        const customerNid = (data.sellerNid || "").trim();

        const customerSupplier = {
            supplierId: null,
            type: "customer",
            name: customerName,
            phone: customerPhone,
            address: customerAddress,
            nid: customerNid
        };

        // 2. Normalize Inbound IMEIs
        const imeiList = [];
        if (data.imei1 && data.imei1.trim()) {
            imeiList.push({
                imei1: data.imei1.trim(),
                imei2: (data.imei2 || "").trim()
            });
        }
        const hasImei = imeiList.length > 0;

        // 2b. Pre-validate Target Store Product, Variant & IMEI before creating trade-in records
        const isBuybackOnly = !data.targetProduct; // Option 4
        const getImeiVal = (im) => (typeof im === "object" && im !== null ? String(im.imei1 || "").trim() : String(im || "").trim());
        let preloadedStoreProduct = null;
        let matchedTargetVariantIndex = -1;
        let requestedImeiObj = null;
        let requestedImei1 = "";

        if (!isBuybackOnly && data.targetProduct && data.targetProduct.productId) {
            if (!ObjectId.isValid(data.targetProduct.productId)) {
                return res.status(400).send({ success: false, message: "Invalid target store product ID" });
            }
            const targetProdId = new ObjectId(data.targetProduct.productId);
            preloadedStoreProduct = await productCollection.findOne(
                { _id: targetProdId },
                { projection: { variants: 1, hasImei: 1, status: 1, name: 1 } }
            );

            if (!preloadedStoreProduct || !Array.isArray(preloadedStoreProduct.variants)) {
                return res.status(404).send({ success: false, message: "Target store product not found" });
            }

            const tVarId = String(data.targetProduct.variantId || "").trim();
            const tBarcode = String(data.targetProduct.barcode || "").trim();
            const tVarTitle = String(data.targetProduct.variantTitle || "").trim();

            if (tVarId) {
                matchedTargetVariantIndex = preloadedStoreProduct.variants.findIndex(
                    (v) => String(v.variantId || "").trim() === tVarId
                );
            } else if (tBarcode) {
                matchedTargetVariantIndex = preloadedStoreProduct.variants.findIndex(
                    (v) => String(v.barcode || "").trim() === tBarcode
                );
            } else if (tVarTitle) {
                matchedTargetVariantIndex = preloadedStoreProduct.variants.findIndex(
                    (v) => String(v.title || "").trim() === tVarTitle
                );
            } else if (preloadedStoreProduct.variants.length === 1) {
                matchedTargetVariantIndex = 0;
            }

            if (matchedTargetVariantIndex === -1) {
                return res.status(400).send({
                    success: false,
                    message: "Target store product variant could not be identified"
                });
            }

            const targetVariant = preloadedStoreProduct.variants[matchedTargetVariantIndex];
            if ((Number(targetVariant.quantity) || 0) <= 0) {
                return res.status(400).send({
                    success: false,
                    message: `${preloadedStoreProduct.name || "Target product"} (${targetVariant.title || "Standard"}) is out of stock`
                });
            }

            const rawReqImei = data.targetProduct.selectedImei || (Array.isArray(data.targetProduct.imeis) ? data.targetProduct.imeis[0] : null);
            requestedImei1 = getImeiVal(rawReqImei);
            if (requestedImei1 && Array.isArray(targetVariant.imeis) && targetVariant.imeis.length > 0) {
                const foundImei = targetVariant.imeis.find((im) => getImeiVal(im) === requestedImei1);
                if (!foundImei) {
                    return res.status(400).send({
                        success: false,
                        message: `Selected IMEI (${requestedImei1}) is not available in stock for this variant`
                    });
                }
                requestedImeiObj = foundImei;
            } else if (rawReqImei) {
                requestedImeiObj = rawReqImei;
            }
        }

        // 3. Register Incoming Phone into productCollection (So it can be resold or repaired)
        const tradeInVariantId = await generateVariantId();
        const tradeInValue = Number(data.tradeInValue) || 0;
        const targetResalePrice = Number(data.targetResalePrice) || tradeInValue;
        const repairCost = Number(data.repairCost) || 0;
        const totalInvestment = tradeInValue + repairCost;
        const isPendingRepair = Boolean(data.isPendingRepair);

        const inboundBatch = {
            batchId: new ObjectId().toString(),
            invoiceNo: exchangeNo,
            supplierId: null,
            supplierName: customerName,
            supplierType: "customer",
            purchasePrice: tradeInValue,
            receivedQuantity: 1,
            remainingQuantity: 1,
            imeis: imeiList,
            purchaseDate: now,
            createdAt: now
        };

        const newUsedProductDoc = {
            name: data.productName.trim(),
            brand: (data.brand || "").trim(),
            model: (data.model || "").trim(),
            category: data.category && ObjectId.isValid(data.category) ? new ObjectId(data.category) : data.category,
            condition: "used",
            isExchange: true,
            exchangeNo: exchangeNo,
            productType: "simple",
            hasImei: hasImei,
            status: isPendingRepair ? "pending_repair" : "active",
            warranty: 0,
            image: (data.images?.[0]?.url) || (data.phonePhotos?.[0]?.url) || "",
            images: Array.isArray(data.images) && data.images.length > 0
                ? data.images
                : (data.phonePhotos || []).map(p => ({ url: p.url, publicId: p.publicId })),
            variants: [
                {
                    variantId: tradeInVariantId,
                    title: (data.variant || "Standard").trim(),
                    barcode: (data.imei1 || tradeInVariantId).trim(),
                    purchasePrice: tradeInValue,
                    retailPrice: targetResalePrice,
                    mrp: targetResalePrice,
                    quantity: 1,
                    batches: [inboundBatch],
                    imeis: imeiList,
                    batteryHealth: data.batteryHealth ? Number(data.batteryHealth) : null,
                    physicalGrade: data.physicalGrade || "good",
                    createdAt: now,
                    updatedAt: now
                }
            ],
            quantity: 1,
            createdAt: now,
            updatedAt: now
        };

        const productInsertResult = await productCollection.insertOne(newUsedProductDoc);
        const inboundProductId = productInsertResult.insertedId;

        // 4. Save Inbound Record in purchaseCollection (Stock In)
        const rawShopPayout = Math.max(0, Number(data.shopPayoutAmount) || 0);
        const rawCustomerPaid = Math.max(0, Number(data.customerPaidAmount) || 0);

        const storePrice = !isBuybackOnly
            ? Math.max(0, Number(data.settlementSummary?.targetPrice ?? data.targetProduct?.price) || 0)
            : 0;
        const netDifference = storePrice - tradeInValue;
        const isPayOut = !isBuybackOnly && netDifference < 0;
        const isPayIn = !isBuybackOnly && netDifference > 0;

        const customerPaidAmount = isPayIn ? Math.min(netDifference, rawCustomerPaid) : 0;
        const shopPayoutAmount = isBuybackOnly
            ? Math.min(tradeInValue, rawShopPayout)
            : (isPayOut ? Math.min(Math.abs(netDifference), rawShopPayout) : 0);

        const selectedCashMethod = data.paymentMethod || "Cash";
        const purchasePaid = isBuybackOnly
            ? shopPayoutAmount
            : (isPayOut ? Math.min(tradeInValue, storePrice + shopPayoutAmount) : tradeInValue);
        const purchaseDue = Math.max(0, tradeInValue - purchasePaid);
        const purchasePaymentMethod = isBuybackOnly
            ? selectedCashMethod
            : (isPayOut && shopPayoutAmount > 0 ? `Split (Trade-In + ${selectedCashMethod})` : "Trade-In Credit");
        const purchasePaymentStatus = purchaseDue === 0 ? "paid" : (purchasePaid > 0 ? "partial" : "due");

        const purchasePayments = isBuybackOnly
            ? [
                {
                    paymentId: generatePaymentId(),
                    method: purchasePaymentMethod,
                    amount: purchasePaid,
                    date: now,
                    note: "Cash paid to customer for device buyback"
                }
            ]
            : [
                {
                    paymentId: generatePaymentId(),
                    method: "Trade-In Credit",
                    amount: isPayOut ? storePrice : tradeInValue,
                    date: now,
                    note: `Trade-in credit applied for ${data.productName}`
                },
                ...(isPayOut && shopPayoutAmount > 0 ? [{
                    paymentId: generatePaymentId(),
                    method: selectedCashMethod,
                    amount: shopPayoutAmount,
                    date: now,
                    note: "Cash payout to customer for trade-in balance"
                }] : [])
            ];

        const purchaseDoc = {
            invoiceNo: exchangeNo,
            exchangeNo: exchangeNo,
            purchaseType: "exchange",
            isExchange: true,
            purchaseDate: now.toLocaleDateString("en-CA"),
            createdAt: now,
            updatedAt: now,

            supplierId: null,
            supplierName: customerName,
            supplier: customerSupplier,

            productId: inboundProductId,
            productName: data.productName.trim(),
            condition: "used",
            hasImei: hasImei,
            totalQuantity: 1,
            totalVariants: 1,
            totalImeis: imeiList.length,
            variants: [
                {
                    variantId: tradeInVariantId,
                    title: (data.variant || "Standard").trim(),
                    barcode: (data.imei1 || tradeInVariantId).trim(),
                    purchasePrice: tradeInValue,
                    retailPrice: targetResalePrice,
                    mrp: targetResalePrice,
                    quantity: 1,
                    imeis: imeiList
                }
            ],

            subtotal: tradeInValue,
            extraCost: repairCost,
            shippingCost: 0,
            totalCost: totalInvestment,
            paidAmount: purchasePaid,
            dueAmount: purchaseDue,
            paymentStatus: purchasePaymentStatus,
            paymentMethod: purchasePaymentMethod,
            payments: purchasePayments,

            exchangeDetails: {
                optionId: data.settlementSummary?.optionId || (isBuybackOnly ? 4 : 1),
                optionType: data.settlementSummary?.typeName || (isBuybackOnly ? "Purchase" : "Exchange"),
                usedTime: data.usedTime || "",
                batteryHealth: data.batteryHealth,
                physicalGrade: data.physicalGrade || "good",
                accessories: data.accessories || { box: false, charger: false, memo: false },
                hasRepairHistory: Boolean(data.hasRepairHistory),
                repairHistoryDetails: data.repairHistoryDetails || "",
                hasDeviceIssues: Boolean(data.hasDeviceIssues),
                deviceIssuesDetails: data.deviceIssuesDetails || "",
                repairCost: repairCost,
                isPendingRepair: isPendingRepair,
                phonePhotos: data.phonePhotos || [],
                targetProduct: data.targetProduct || null,
                settlementSummary: data.settlementSummary || null
            },

            returnStatus: "none",
            refundAmount: 0,
            returns: []
        };

        const purchaseResult = await purchaseCollection.insertOne(purchaseDoc);

        // 5. If Store Device Swapped (Options 1, 2, 3): Deduct Stock & Save to salesCollection
        let saleResult = null;
        let saleInvoiceNo = null;

        if (!isBuybackOnly && data.targetProduct && data.targetProduct.productId && preloadedStoreProduct && matchedTargetVariantIndex !== -1) {
            saleInvoiceNo = generateInvoiceNo();
            const targetProdId = new ObjectId(data.targetProduct.productId);
            const storeProduct = preloadedStoreProduct;
            const matchedVariant = storeProduct.variants[matchedTargetVariantIndex];
            const targetVariantId = String(matchedVariant?.variantId || data.targetProduct.variantId || '').trim();

            if (storeProduct && Array.isArray(storeProduct.variants)) {
                let soldImei = null;
                const updatedVariants = storeProduct.variants.map((v, vIdx) => {
                    if (vIdx !== matchedTargetVariantIndex) return v;

                    const newQty = Math.max(0, (Number(v.quantity) || 0) - 1);
                    const batches = Array.isArray(v.batches) ? v.batches : [];
                    let updatedBatches = batches;

                    if (requestedImei1) {
                        // Deduct the specific batch containing the selected IMEI
                        let imeiBatchIdx = batches.findIndex(
                            (b) => (Number(b.remainingQuantity) || 0) > 0 && Array.isArray(b.imeis) && b.imeis.some((im) => getImeiVal(im) === requestedImei1)
                        );
                        if (imeiBatchIdx === -1) {
                            imeiBatchIdx = batches.findIndex(
                                (b) => Array.isArray(b.imeis) && b.imeis.some((im) => getImeiVal(im) === requestedImei1)
                            );
                        }

                        if (imeiBatchIdx !== -1) {
                            updatedBatches = batches.map((batch, bIdx) => {
                                if (bIdx !== imeiBatchIdx) return batch;
                                const matchedInBatch = batch.imeis.find((im) => getImeiVal(im) === requestedImei1);
                                soldImei = matchedInBatch || requestedImeiObj;
                                const avail = Number(batch.remainingQuantity) || 0;
                                return {
                                    ...batch,
                                    remainingQuantity: Math.max(0, avail - 1),
                                    imeis: batch.imeis.filter((im) => getImeiVal(im) !== requestedImei1)
                                };
                            });
                        } else {
                            // Fallback: deduct 1 unit FIFO from batches if IMEI wasn't stored at batch level
                            let remainingToDeduct = 1;
                            updatedBatches = batches.map((batch) => {
                                if (remainingToDeduct <= 0) return batch;
                                const avail = Number(batch.remainingQuantity) || 0;
                                if (avail <= 0) return batch;
                                remainingToDeduct -= 1;
                                return { ...batch, remainingQuantity: avail - 1 };
                            });
                            soldImei = requestedImeiObj;
                        }
                    } else {
                        // Legacy fallback when no specific IMEI is supplied: FIFO batch deduction
                        let remainingToDeduct = 1;
                        updatedBatches = batches.map((batch) => {
                            if (remainingToDeduct <= 0) return batch;
                            const avail = Number(batch.remainingQuantity) || 0;
                            if (avail <= 0) return batch;

                            remainingToDeduct -= 1;
                            const newRem = avail - 1;

                            if (Array.isArray(batch.imeis) && batch.imeis.length > 0 && !soldImei) {
                                soldImei = batch.imeis[0];
                                return {
                                    ...batch,
                                    remainingQuantity: newRem,
                                    imeis: batch.imeis.slice(1)
                                };
                            }

                            return { ...batch, remainingQuantity: newRem };
                        });
                    }

                    let updatedImeis = v.imeis;
                    if (soldImei && Array.isArray(v.imeis)) {
                        const sImei1 = getImeiVal(soldImei);
                        updatedImeis = v.imeis.filter((im) => getImeiVal(im) !== sImei1);
                    }

                    return {
                        ...v,
                        quantity: newQty,
                        batches: updatedBatches,
                        imeis: updatedImeis,
                        updatedAt: now
                    };
                });

                const totalStock = updatedVariants.reduce((sum, v) => sum + (Number(v.quantity) || 0), 0);
                await productCollection.updateOne(
                    { _id: targetProdId },
                    { $set: { variants: updatedVariants, quantity: totalStock, updatedAt: now } }
                );

                // Financials for Sale
                const subtotalPrice = Number(data.settlementSummary?.storeBasePrice || data.targetProduct.mrp) || storePrice;
                const discountAmt = Number(data.settlementSummary?.discountAmount || data.targetProduct.discountAmount) || 0;
                const tradeInAppliedToSale = Math.min(storePrice, tradeInValue);
                const totalSettledPaid = Math.min(storePrice, tradeInAppliedToSale + customerPaidAmount);
                const customerDue = Math.max(0, storePrice - totalSettledPaid);
                const salePaymentStatus = customerDue === 0 ? "paid" : (totalSettledPaid > 0 ? "partial" : "due");
                const salePaymentMethod = customerPaidAmount > 0 ? `Split (Trade-In + ${selectedCashMethod})` : "Trade-In Credit";

                const saleDoc = {
                    invoiceNo: saleInvoiceNo,
                    isExchange: true,
                    saleType: "exchange",
                    exchangeNo: exchangeNo,
                    exchangeId: purchaseResult.insertedId,

                    customer: {
                        name: customerName,
                        phone: customerPhone,
                        address: customerAddress,
                        nid: customerNid
                    },

                    items: [
                        {
                            productId: targetProdId,
                            variantId: targetVariantId,
                            name: data.targetProduct.name,
                            brand: data.targetProduct.brand || "",
                            model: data.targetProduct.model || "",
                            image: data.targetProduct.image || "",
                            variantTitle: data.targetProduct.variantTitle || "Standard",
                            barcode: data.targetProduct.barcode || "",
                            priceType: "mrp",
                            unitPrice: subtotalPrice,
                            quantity: 1,
                            total: storePrice,
                            warranty: 12,
                            hasImei: Boolean(soldImei),
                            imeis: soldImei ? [soldImei] : [],
                            returnedQuantity: 0,
                            returnedImeis: [],
                            returnStatus: "none"
                        }
                    ],

                    subtotal: subtotalPrice,
                    discountType: data.discountType || "flat",
                    discountValue: Number(data.storeDiscount) || 0,
                    discountAmount: discountAmt,
                    deliveryFee: 0,
                    totalPayable: storePrice,

                    tradeInCredit: tradeInValue,
                    cashPaid: customerPaidAmount,
                    shopPayout: shopPayoutAmount,

                    tradeInDevice: {
                        productName: data.productName.trim(),
                        variantTitle: data.variant || "Standard",
                        imei1: data.imei1 || "",
                        imei2: data.imei2 || "",
                        condition: "used",
                        tradeInValue: tradeInValue,
                        purchaseInvoiceNo: exchangeNo
                    },

                    paymentMethod: salePaymentMethod,
                    payments: [
                        {
                            paymentId: generatePaymentId(),
                            method: "Trade-In Credit",
                            amount: tradeInAppliedToSale,
                            date: now,
                            note: `Trade-in credit from ${data.productName}`
                        },
                        ...(customerPaidAmount > 0 ? [{
                            paymentId: generatePaymentId(),
                            method: selectedCashMethod,
                            amount: customerPaidAmount,
                            date: now,
                            note: `Customer pay-in (${selectedCashMethod})`
                        }] : [])
                    ],

                    paidAmount: totalSettledPaid,
                    dueAmount: customerDue,
                    paymentStatus: salePaymentStatus,
                    orderStatus: "completed",
                    returnStatus: "none",
                    refundAmount: 0,
                    returns: [],
                    saleDate: now.toISOString(),
                    createdAt: now,
                    updatedAt: now
                };

                saleResult = await salesCollection.insertOne(saleDoc);
            }
        }

        res.send({
            success: true,
            message: isBuybackOnly ? "Device buyback recorded successfully!" : "Device exchange completed successfully!",
            exchangeNo,
            purchaseId: purchaseResult.insertedId,
            saleInvoiceNo: saleInvoiceNo || null,
            inboundProductId
        });

    } catch (err) {
        console.error("Error processing exchange:", err);
        res.status(500).send({ message: "Failed to process exchange", error: err.message });
    }
};

module.exports = {
    getExchanges,
    getExchangeById,
    createExchange
};
