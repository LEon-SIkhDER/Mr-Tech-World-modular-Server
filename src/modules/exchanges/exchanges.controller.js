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
                isResalePriceSet: {
                    $and: [
                        { $gt: ["$targetResalePrice", 0] },
                        { $ne: ["$exchangeDetails.isResalePriceSet", false] }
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

function buildExchangeTransactions(exchange) {
    if (!exchange) return [];

    const purchasePayments = Array.isArray(exchange.payments) ? exchange.payments : [];
    const salePayments = Array.isArray(exchange.salePayments) ? exchange.salePayments : [];
    const hasPurchaseTradeInCredit = purchasePayments.some((p) => p?.method === "Trade-In Credit");

    const normalizeEntry = (entry, source) => {
        const note = typeof entry?.note === "string" ? entry.note : "";
        const description = typeof entry?.description === "string" ? entry.description : note;
        const hasRemainingDue = entry?.remainingDue !== undefined && entry?.remainingDue !== null && entry?.remainingDue !== "";
        const parsedRemainingDue = hasRemainingDue ? Number(entry.remainingDue) : null;

        return {
            paymentId: entry?.paymentId || "",
            method: entry?.method || "",
            amount: Number(entry?.amount) || 0,
            date: entry?.date || null,
            description,
            note,
            remainingDue: Number.isFinite(parsedRemainingDue) ? parsedRemainingDue : null,
            source
        };
    };

    const combined = [
        ...purchasePayments.map((p) => normalizeEntry(p, "purchase")),
        ...salePayments
            .filter((p) => !(hasPurchaseTradeInCredit && p?.method === "Trade-In Credit"))
            .map((p) => normalizeEntry(p, "sale"))
    ].filter((tx) => tx.amount > 0);

    combined.sort((a, b) => {
        const tA = a.date ? new Date(a.date).getTime() : 0;
        const tB = b.date ? new Date(b.date).getTime() : 0;
        return (Number.isNaN(tA) ? 0 : tA) - (Number.isNaN(tB) ? 0 : tB);
    });

    return combined;
}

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

        const exchangeRecord = results[0];
        exchangeRecord.transactions = buildExchangeTransactions(exchangeRecord);

        res.send(exchangeRecord);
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
            if (preloadedStoreProduct.status && preloadedStoreProduct.status !== "active") {
                return res.status(400).send({
                    success: false,
                    message: `Target store product "${preloadedStoreProduct.name || "Device"}" is currently ${preloadedStoreProduct.status} and cannot be exchanged.`
                });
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
            if (data.imei1 && requestedImei1 && String(data.imei1).trim().toLowerCase() === requestedImei1.toLowerCase()) {
                return res.status(400).send({
                    success: false,
                    message: "Customer trade-in IMEI cannot be the same as the outbound store device IMEI."
                });
            }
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
        const tradeInValue = Math.max(0, Number(data.tradeInValue) || 0);
        const repairCost = Math.max(0, Number(data.repairCost) || 0);
        const totalInvestment = tradeInValue + repairCost;
        const isPendingRepair = Boolean(data.isPendingRepair);
        const rawTargetResale = Math.max(0, Number(data.targetResalePrice) || 0);
        const isResalePriceSet = rawTargetResale > 0;
        const targetResalePrice = rawTargetResale > 0 ? rawTargetResale : (isPendingRepair ? 0 : tradeInValue);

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
                isResalePriceSet: isResalePriceSet,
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

// Helper: Generate Payment ID for settlement updates
function generateExchangePaymentId() {
    const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    let code = '';
    for (let i = 0; i < 5; i++) {
        code += chars[crypto.randomInt(0, chars.length)];
    }
    return `PAY-${code}`;
}

const updateExchange = async (req, res) => {
    const { purchaseCollection, productCollection, salesCollection } = getCollections();

    try {
        const { id } = req.params;
        const trimmedId = String(id || "").trim();
        if (!trimmedId) {
            return res.status(400).send({ success: false, message: "Exchange identifier is required" });
        }

        const orIdMatch = [{ exchangeNo: trimmedId }, { invoiceNo: trimmedId }];
        if (ObjectId.isValid(trimmedId)) {
            orIdMatch.push({ _id: new ObjectId(trimmedId) });
        }

        const existingExchange = await purchaseCollection.findOne({
            $and: [baseExchangeMatch, { $or: orIdMatch }]
        });

        if (!existingExchange) {
            return res.status(404).send({ success: false, message: "Exchange record not found" });
        }

        const data = req.body || {};
        const now = new Date();

        // Lookup linked inbound product and linked outbound sale
        const inboundProductId = existingExchange.productId && ObjectId.isValid(existingExchange.productId)
            ? new ObjectId(existingExchange.productId)
            : null;
        const inboundProduct = inboundProductId
            ? await productCollection.findOne({ _id: inboundProductId })
            : null;

        const linkedSale = await salesCollection.findOne({
            $or: [
                { exchangeId: existingExchange._id },
                { exchangeId: existingExchange._id.toString() },
                ...(existingExchange.exchangeNo ? [{ exchangeNo: existingExchange.exchangeNo }] : [])
            ]
        });

        // 1. Resolve Customer KYC updates
        const nextCustomerName = data.sellerName !== undefined
            ? String(data.sellerName || "").trim() || "Walk-In Customer"
            : (existingExchange.supplier?.name || existingExchange.supplierName || "Walk-In Customer");
        const nextCustomerPhone = data.sellerNumber !== undefined
            ? String(data.sellerNumber || "").trim()
            : (existingExchange.supplier?.phone || "");
        const nextCustomerNid = data.sellerNid !== undefined
            ? String(data.sellerNid || "").trim()
            : (existingExchange.supplier?.nid || "");
        const nextCustomerAddress = data.sellerAddress !== undefined
            ? String(data.sellerAddress || "").trim()
            : (existingExchange.supplier?.address || "");

        // 2. Resolve Inbound Device & Pricing updates
        const nextProductName = data.productName !== undefined
            ? String(data.productName || "").trim()
            : existingExchange.productName;
        if (!nextProductName) {
            return res.status(400).send({ success: false, message: "Customer device name cannot be empty" });
        }

        const nextBrand = data.brand !== undefined ? String(data.brand || "").trim() : (inboundProduct?.brand || "");
        const nextModel = data.model !== undefined ? String(data.model || "").trim() : (inboundProduct?.model || "");
        const firstExVariant = Array.isArray(existingExchange.variants) ? existingExchange.variants[0] : null;
        const firstProdVariant = Array.isArray(inboundProduct?.variants) ? inboundProduct.variants[0] : null;
        const nextVariantTitle = data.variant !== undefined
            ? (String(data.variant || "").trim() || "Standard")
            : (firstExVariant?.title || firstProdVariant?.title || "Standard");

        const existingDetails = existingExchange.exchangeDetails || {};
        const nextPhysicalGrade = data.physicalGrade !== undefined
            ? String(data.physicalGrade || "good").trim().toLowerCase()
            : (existingDetails.physicalGrade || "good");
        const nextBatteryHealth = data.batteryHealth !== undefined
            ? (data.batteryHealth === null || data.batteryHealth === "" ? null : Number(data.batteryHealth))
            : (existingDetails.batteryHealth ?? null);
        const nextUsedTime = data.usedTime !== undefined
            ? String(data.usedTime || "").trim()
            : (existingDetails.usedTime || "");
        const nextHasDeviceIssues = data.hasDeviceIssues !== undefined
            ? Boolean(data.hasDeviceIssues)
            : Boolean(existingDetails.hasDeviceIssues);
        const nextDeviceIssuesDetails = data.deviceIssuesDetails !== undefined
            ? String(data.deviceIssuesDetails || "").trim()
            : (existingDetails.deviceIssuesDetails || "");
        const nextHasRepairHistory = data.hasRepairHistory !== undefined
            ? Boolean(data.hasRepairHistory)
            : Boolean(existingDetails.hasRepairHistory);
        const nextRepairHistoryDetails = data.repairHistoryDetails !== undefined
            ? String(data.repairHistoryDetails || "").trim()
            : (existingDetails.repairHistoryDetails || "");
        const nextAccessories = data.accessories !== undefined
            ? {
                box: Boolean(data.accessories?.box),
                charger: Boolean(data.accessories?.charger),
                memo: Boolean(data.accessories?.memo)
            }
            : (existingDetails.accessories || { box: false, charger: false, memo: false });

        const tradeInValue = Number(existingExchange.subtotal ?? firstExVariant?.purchasePrice ?? 0);
        const nextRepairCost = data.repairCost !== undefined
            ? Math.max(0, Number(data.repairCost) || 0)
            : Math.max(0, Number(existingExchange.extraCost ?? existingDetails.repairCost ?? 0));
        const nextTotalInvestment = tradeInValue + nextRepairCost;

        const currentResalePrice = Number(firstProdVariant?.mrp ?? firstExVariant?.mrp ?? firstExVariant?.retailPrice ?? 0);
        const nextTargetResalePrice = data.targetResalePrice !== undefined
            ? Math.max(0, Number(data.targetResalePrice) || 0)
            : currentResalePrice;
        const nextIsResalePriceSet = nextTargetResalePrice > 0
            ? true
            : Boolean(existingDetails.isResalePriceSet && nextTargetResalePrice > 0);

        // 3. Validate & resolve Device Lifecycle Status
        const currentProdStock = inboundProduct
            ? (Array.isArray(inboundProduct.variants) && inboundProduct.variants.length > 0
                ? inboundProduct.variants.reduce((sum, v) => sum + (Number(v.quantity) || 0), 0)
                : (Number(inboundProduct.quantity) || 0))
            : 0;
        const isDeviceSoldOrRemoved = !inboundProduct || inboundProduct.status === "sold" || currentProdStock <= 0;

        let nextDeviceStatus = inboundProduct?.status || (existingDetails.isPendingRepair ? "pending_repair" : "active");
        if (data.deviceStatus !== undefined) {
            const requestedStatus = String(data.deviceStatus || "").trim().toLowerCase();
            const allowedStatuses = ["active", "pending_repair", "deactive"];
            if (!allowedStatuses.includes(requestedStatus)) {
                return res.status(400).send({
                    success: false,
                    message: "Invalid device status. Allowed: active, pending_repair, deactive"
                });
            }
            if (isDeviceSoldOrRemoved) {
                return res.status(400).send({
                    success: false,
                    message: "Cannot change status because the trade-in device has already been resold or removed."
                });
            }
            if (requestedStatus === "active" && nextTargetResalePrice <= 0) {
                return res.status(400).send({
                    success: false,
                    message: "Please set a valid Target Resale Price (> 0) before marking this device Active."
                });
            }
            nextDeviceStatus = requestedStatus;
        }
        const nextIsPendingRepair = nextDeviceStatus === "pending_repair";

        // 4. Handle Due Settlement (if settleDueAmount > 0)
        const rawSettleAmount = data.settleDueAmount ?? data.settlementAmount ?? data.amount;
        const settleDueAmount = Math.max(0, Number(rawSettleAmount) || 0);
        const settlePaymentMethod = String(data.settlePaymentMethod || data.paymentMethod || "Cash").trim() || "Cash";
        const settleNote = typeof data.settleNote === "string" ? data.settleNote.trim() : "";
        const purchaseUpdateFields = {};
        let settledEntry = null;

        if (settleDueAmount > 0) {
            const saleDue = Number(linkedSale?.dueAmount) || 0;
            const purchaseDue = Number(existingExchange.dueAmount) || 0;

            if (saleDue > 0 && linkedSale) {
                const payAmt = Math.min(settleDueAmount, saleDue);
                const newSaleDue = Math.max(0, saleDue - payAmt);
                const newSalePaid = (Number(linkedSale.paidAmount) || 0) + payAmt;
                const newCashPaid = (Number(linkedSale.cashPaid) || 0) + payAmt;
                const newSalePayStatus = newSaleDue === 0 ? "paid" : "partial";
                const newPaymentEntry = {
                    paymentId: generateExchangePaymentId(),
                    method: settlePaymentMethod,
                    amount: payAmt,
                    date: now,
                    note: settleNote || "Exchange due settlement",
                    remainingDue: newSaleDue
                };

                const saleSetPayload = {
                    paidAmount: newSalePaid,
                    cashPaid: newCashPaid,
                    dueAmount: newSaleDue,
                    paymentStatus: newSalePayStatus,
                    updatedAt: now
                };
                const saleUpdateOp = Array.isArray(linkedSale.payments)
                    ? { $set: saleSetPayload, $push: { payments: newPaymentEntry } }
                    : { $set: { ...saleSetPayload, payments: [newPaymentEntry] } };

                await salesCollection.updateOne({ _id: linkedSale._id }, saleUpdateOp);
                settledEntry = newPaymentEntry;
            } else if (purchaseDue > 0) {
                const payAmt = Math.min(settleDueAmount, purchaseDue);
                const newPurchaseDue = Math.max(0, purchaseDue - payAmt);
                const newPurchasePaid = (Number(existingExchange.paidAmount) || 0) + payAmt;
                const newPurchasePayStatus = newPurchaseDue === 0 ? "paid" : "partial";
                const newPaymentEntry = {
                    paymentId: generateExchangePaymentId(),
                    method: settlePaymentMethod,
                    amount: payAmt,
                    date: now,
                    note: settleNote || "Shop payout due settlement",
                    remainingDue: newPurchaseDue
                };

                purchaseUpdateFields.paidAmount = newPurchasePaid;
                purchaseUpdateFields.dueAmount = newPurchaseDue;
                purchaseUpdateFields.paymentStatus = newPurchasePayStatus;
                if (Array.isArray(existingExchange.payments)) {
                    purchaseUpdateFields._pushPayment = newPaymentEntry;
                } else {
                    purchaseUpdateFields.payments = [newPaymentEntry];
                }
                settledEntry = newPaymentEntry;

                if (linkedSale) {
                    await salesCollection.updateOne(
                        { _id: linkedSale._id },
                        {
                            $inc: { shopPayout: payAmt },
                            $set: { updatedAt: now }
                        }
                    );
                }
            } else {
                return res.status(400).send({
                    success: false,
                    message: "This exchange has no remaining due balance to settle."
                });
            }
        }

        // 5. Update purchaseCollection (exchange document)
        const updatedPurchaseVariants = Array.isArray(existingExchange.variants)
            ? existingExchange.variants.map((v, idx) =>
                idx === 0
                    ? {
                        ...v,
                        title: nextVariantTitle,
                        retailPrice: nextTargetResalePrice,
                        mrp: nextTargetResalePrice
                    }
                    : v
            )
            : existingExchange.variants;

        const { _pushPayment, ...restPurchaseFields } = purchaseUpdateFields;
        const purchaseSetPayload = {
            ...restPurchaseFields,
            supplierName: nextCustomerName,
            "supplier.name": nextCustomerName,
            "supplier.phone": nextCustomerPhone,
            "supplier.nid": nextCustomerNid,
            "supplier.address": nextCustomerAddress,
            productName: nextProductName,
            variants: updatedPurchaseVariants,
            extraCost: nextRepairCost,
            totalCost: nextTotalInvestment,
            "exchangeDetails.physicalGrade": nextPhysicalGrade,
            "exchangeDetails.batteryHealth": nextBatteryHealth,
            "exchangeDetails.usedTime": nextUsedTime,
            "exchangeDetails.hasDeviceIssues": nextHasDeviceIssues,
            "exchangeDetails.deviceIssuesDetails": nextHasDeviceIssues ? nextDeviceIssuesDetails : "",
            "exchangeDetails.hasRepairHistory": nextHasRepairHistory,
            "exchangeDetails.repairHistoryDetails": nextHasRepairHistory ? nextRepairHistoryDetails : "",
            "exchangeDetails.accessories": nextAccessories,
            "exchangeDetails.repairCost": nextRepairCost,
            "exchangeDetails.isPendingRepair": nextIsPendingRepair,
            "exchangeDetails.isResalePriceSet": nextIsResalePriceSet,
            updatedAt: now
        };

        const purchaseUpdateOp = { $set: purchaseSetPayload };
        if (_pushPayment) {
            purchaseUpdateOp.$push = { payments: _pushPayment };
        }
        await purchaseCollection.updateOne({ _id: existingExchange._id }, purchaseUpdateOp);

        // 6. Sync inbound product in productCollection
        if (inboundProduct) {
            const updatedProdVariants = Array.isArray(inboundProduct.variants)
                ? inboundProduct.variants.map((v, idx) => {
                    if (idx !== 0) return v;
                    const updatedBatches = Array.isArray(v.batches)
                        ? v.batches.map((b, bIdx) => (bIdx === 0 ? { ...b, supplierName: nextCustomerName } : b))
                        : v.batches;
                    return {
                        ...v,
                        title: nextVariantTitle,
                        retailPrice: nextTargetResalePrice,
                        mrp: nextTargetResalePrice,
                        batteryHealth: nextBatteryHealth,
                        physicalGrade: nextPhysicalGrade,
                        batches: updatedBatches,
                        updatedAt: now
                    };
                })
                : inboundProduct.variants;

            await productCollection.updateOne(
                { _id: inboundProduct._id },
                {
                    $set: {
                        name: nextProductName,
                        brand: nextBrand,
                        model: nextModel,
                        status: isDeviceSoldOrRemoved ? inboundProduct.status : nextDeviceStatus,
                        variants: updatedProdVariants,
                        updatedAt: now
                    }
                }
            );
        }

        // 7. Sync customer KYC & trade-in info on linked outbound sale (if any)
        if (linkedSale) {
            await salesCollection.updateOne(
                { _id: linkedSale._id },
                {
                    $set: {
                        "customer.name": nextCustomerName,
                        "customer.phone": nextCustomerPhone,
                        "customer.nid": nextCustomerNid,
                        "customer.address": nextCustomerAddress,
                        "tradeInDevice.productName": nextProductName,
                        "tradeInDevice.variantTitle": nextVariantTitle,
                        updatedAt: now
                    }
                }
            );
        }

        res.send({
            success: true,
            message: "Exchange updated successfully",
            exchangeId: existingExchange._id,
            deviceStatus: isDeviceSoldOrRemoved ? inboundProduct?.status || "removed" : nextDeviceStatus,
            ...(settledEntry ? { settlement: settledEntry } : {})
        });
    } catch (err) {
        console.error("Error updating exchange:", err);
        res.status(500).send({ success: false, message: "Failed to update exchange", error: err.message });
    }
};

const deleteExchange = async (req, res) => {
    const { purchaseCollection, productCollection, salesCollection } = getCollections();

    try {
        const { id } = req.params;
        const trimmedId = String(id || "").trim();
        if (!trimmedId) {
            return res.status(400).send({ success: false, message: "Exchange identifier is required" });
        }

        const orIdMatch = [{ exchangeNo: trimmedId }, { invoiceNo: trimmedId }];
        if (ObjectId.isValid(trimmedId)) {
            orIdMatch.push({ _id: new ObjectId(trimmedId) });
        }

        const existingExchange = await purchaseCollection.findOne({
            $and: [baseExchangeMatch, { $or: orIdMatch }]
        });

        if (!existingExchange) {
            return res.status(404).send({ success: false, message: "Exchange record not found" });
        }

        const now = new Date();
        const inboundProductId = existingExchange.productId && ObjectId.isValid(existingExchange.productId)
            ? new ObjectId(existingExchange.productId)
            : null;

        // 1. Block deletion if the inbound trade-in phone was already resold in another sale
        if (inboundProductId) {
            const resaleDoc = await salesCollection.findOne(
                {
                    $or: [
                        { "items.productId": inboundProductId },
                        { "items.productId": inboundProductId.toString() }
                    ]
                },
                { projection: { invoiceNo: 1 } }
            );
            if (resaleDoc) {
                return res.status(400).send({
                    success: false,
                    message: `Cannot delete exchange because the trade-in device has already been sold (Sale #${resaleDoc.invoiceNo || resaleDoc._id}).`
                });
            }

            const inboundProd = await productCollection.findOne({ _id: inboundProductId });
            if (inboundProd && inboundProd.status === "sold") {
                return res.status(400).send({
                    success: false,
                    message: "Cannot delete exchange because the trade-in device is marked as sold."
                });
            }
        }

        // 2. Check linked outbound sale (Options 1, 2, 3) & restore store product stock
        const linkedSale = await salesCollection.findOne({
            $or: [
                { exchangeId: existingExchange._id },
                { exchangeId: existingExchange._id.toString() },
                ...(existingExchange.exchangeNo ? [{ exchangeNo: existingExchange.exchangeNo }] : [])
            ]
        });

        if (linkedSale) {
            if (linkedSale.returnStatus && linkedSale.returnStatus !== "none") {
                return res.status(400).send({
                    success: false,
                    message: "Cannot delete exchange because its linked outbound sale already has a processed return."
                });
            }

            const getImeiVal = (im) => (typeof im === "object" && im !== null ? String(im.imei1 || "").trim() : String(im || "").trim());
            const soldItems = Array.isArray(linkedSale.items) ? linkedSale.items : [];

            for (const soldItem of soldItems) {
                if (!soldItem.productId || !ObjectId.isValid(soldItem.productId)) continue;
                const storeProdId = new ObjectId(soldItem.productId);
                const storeProd = await productCollection.findOne({ _id: storeProdId });
                if (!storeProd || !Array.isArray(storeProd.variants)) continue;

                const restoreQty = Math.max(1, Number(soldItem.quantity) || 1);
                const soldImeis = Array.isArray(soldItem.imeis) ? soldItem.imeis.filter(Boolean) : [];
                const tVarId = String(soldItem.variantId || "").trim();
                const tBarcode = String(soldItem.barcode || "").trim();
                const tVarTitle = String(soldItem.variantTitle || "").trim();

                let matchedIdx = storeProd.variants.findIndex((v) => tVarId && String(v.variantId || "").trim() === tVarId);
                if (matchedIdx === -1 && tBarcode) {
                    matchedIdx = storeProd.variants.findIndex((v) => String(v.barcode || "").trim() === tBarcode);
                }
                if (matchedIdx === -1 && tVarTitle) {
                    matchedIdx = storeProd.variants.findIndex((v) => String(v.title || "").trim() === tVarTitle);
                }
                if (matchedIdx === -1 && storeProd.variants.length === 1) {
                    matchedIdx = 0;
                }

                if (matchedIdx !== -1) {
                    const updatedVariants = storeProd.variants.map((v, vIdx) => {
                        if (vIdx !== matchedIdx) return v;

                        const existingImeis = Array.isArray(v.imeis) ? [...v.imeis] : [];
                        for (const sIm of soldImeis) {
                            const sVal = getImeiVal(sIm);
                            if (sVal && !existingImeis.some((im) => getImeiVal(im) === sVal)) {
                                existingImeis.push(sIm);
                            }
                        }

                        let updatedBatches = Array.isArray(v.batches) ? [...v.batches] : [];
                        if (updatedBatches.length > 0) {
                            const targetBatchIdx = updatedBatches.findIndex(
                                (b) => Number(b.remainingQuantity || 0) < Number(b.receivedQuantity || 0)
                            );
                            const bIdx = targetBatchIdx !== -1 ? targetBatchIdx : 0;
                            const targetBatch = updatedBatches[bIdx];
                            const batchImeis = Array.isArray(targetBatch.imeis) ? [...targetBatch.imeis] : [];
                            for (const sIm of soldImeis) {
                                const sVal = getImeiVal(sIm);
                                if (sVal && !batchImeis.some((im) => getImeiVal(im) === sVal)) {
                                    batchImeis.push(sIm);
                                }
                            }
                            updatedBatches[bIdx] = {
                                ...targetBatch,
                                remainingQuantity: (Number(targetBatch.remainingQuantity) || 0) + restoreQty,
                                imeis: batchImeis
                            };
                        }

                        return {
                            ...v,
                            quantity: (Number(v.quantity) || 0) + restoreQty,
                            imeis: existingImeis,
                            batches: updatedBatches,
                            updatedAt: now
                        };
                    });

                    const totalStock = updatedVariants.reduce((sum, v) => sum + (Number(v.quantity) || 0), 0);
                    await productCollection.updateOne(
                        { _id: storeProdId },
                        { $set: { variants: updatedVariants, quantity: totalStock, updatedAt: now } }
                    );
                }
            }

            await salesCollection.deleteOne({ _id: linkedSale._id });
        }

        // 3. Delete the inbound trade-in product created by this exchange
        if (inboundProductId) {
            await productCollection.deleteOne({ _id: inboundProductId, isExchange: true });
        }

        // 4. Delete the exchange record from purchaseCollection
        await purchaseCollection.deleteOne({ _id: existingExchange._id });

        res.send({
            success: true,
            message: "Exchange record deleted and inventory restored successfully."
        });
    } catch (err) {
        console.error("Error deleting exchange:", err);
        res.status(500).send({ success: false, message: "Failed to delete exchange record", error: err.message });
    }
};

module.exports = {
    getExchanges,
    getExchangeById,
    createExchange,
    updateExchange,
    deleteExchange
};
