const { ObjectId } = require('mongodb');
const { getCollections } = require('../../config/db');
const { getBatchFallbackUnitCost } = require('../../utils/batchCost');

const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

const getOverview = async (req, res) => {
    const {
        categoryCollection,
        productCollection,
        supplierCollection,
        salesCollection,
        purchaseCollection,
        returnCollection
    } = getCollections();

    try {
        const { date, days, timeZone: requestedTimeZone } = req.query;
        const timeZone = requestedTimeZone || 'Asia/Dhaka';
        const now = new Date();

        // 1. Determine Target "Today" and "Yesterday"
        let targetDateObj;
        if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
            const [y, m, d] = date.split('-').map(Number);
            targetDateObj = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
        } else if (date) {
            targetDateObj = new Date(date);
            if (isNaN(targetDateObj.getTime())) {
                targetDateObj = now;
            }
        } else {
            targetDateObj = now;
        }

        const todayStr = targetDateObj.toLocaleDateString('en-CA', { timeZone });

        // Yesterday relative to todayStr
        const [tY, tM, tD] = todayStr.split('-').map(Number);
        const yesterdayObj = new Date(Date.UTC(tY, tM - 1, tD - 1, 12, 0, 0));
        const yesterdayStr = yesterdayObj.toLocaleDateString('en-CA', { timeZone });

        const daysCount = Math.max(1, Math.min(90, parseInt(days, 10) || 7));
        const startTrendObj = new Date(Date.UTC(tY, tM - 1, tD - daysCount + 1, 12, 0, 0));
        const startTrendStr = startTrendObj.toLocaleDateString('en-CA', { timeZone });
        const profitWindowStart = startTrendStr < yesterdayStr ? startTrendStr : yesterdayStr;

        // 2. High-Performance Parallel MongoDB Aggregations
        const [salesAggResult, productAggResult, categoryCount, supplierCount, returnAggResult] = await Promise.all([
            salesCollection.aggregate([
                {
                    $addFields: {
                        dateObj: { $toDate: { $ifNull: ['$saleDate', '$createdAt'] } },
                        dateStr: {
                            $dateToString: {
                                format: '%Y-%m-%d',
                                date: { $toDate: { $ifNull: ['$saleDate', '$createdAt'] } },
                                timezone: timeZone
                            }
                        }
                    }
                },
                {
                    $facet: {
                        today: [
                            { $match: { dateStr: todayStr } },
                            {
                                $group: {
                                    _id: null,
                                    totalSales: { $sum: { $ifNull: ['$totalPayable', 0] } },
                                    totalCollection: { $sum: { $ifNull: ['$paidAmount', 0] } },
                                    totalDue: { $sum: { $ifNull: ['$dueAmount', 0] } },
                                    soldUnits: { $sum: { $ifNull: ['$totalCartItems', 1] } },
                                    ordersCount: { $sum: 1 },
                                    itemsList: { $push: '$items' }
                                }
                            }
                        ],
                        yesterday: [
                            { $match: { dateStr: yesterdayStr } },
                            {
                                $group: {
                                    _id: null,
                                    totalSales: { $sum: { $ifNull: ['$totalPayable', 0] } },
                                    totalCollection: { $sum: { $ifNull: ['$paidAmount', 0] } },
                                    totalDue: { $sum: { $ifNull: ['$dueAmount', 0] } },
                                    soldUnits: { $sum: { $ifNull: ['$totalCartItems', 1] } },
                                    ordersCount: { $sum: 1 },
                                    itemsList: { $push: '$items' }
                                }
                            }
                        ],
                        dueRecovery: [
                            {
                                $match: {
                                    orderStatus: { $ne: 'cancelled' },
                                    'payments.0': { $exists: true }
                                }
                            },
                            { $unwind: '$payments' },
                            {
                                $addFields: {
                                    paymentDateObj: {
                                        $convert: {
                                            input: '$payments.date',
                                            to: 'date',
                                            onError: null,
                                            onNull: null
                                        }
                                    }
                                }
                            },
                            {
                                $match: {
                                    paymentDateObj: { $ne: null },
                                    'payments.method': { $ne: 'Exchange' }
                                }
                            },
                            {
                                $addFields: {
                                    paymentDateStr: {
                                        $dateToString: {
                                            format: '%Y-%m-%d',
                                            date: '$paymentDateObj',
                                            timezone: timeZone
                                        }
                                    }
                                }
                            },
                            {
                                $match: {
                                    paymentDateStr: { $in: [todayStr, yesterdayStr] },
                                    $expr: {
                                        $or: [
                                            { $eq: ['$payments.type', 'due_collection'] },
                                            { $ne: [{ $ifNull: ['$payments.remainingDue', null] }, null] },
                                            { $gt: ['$paymentDateStr', '$dateStr'] }
                                        ]
                                    }
                                }
                            },
                            {
                                $group: {
                                    _id: '$paymentDateStr',
                                    totalAmount: { $sum: { $ifNull: ['$payments.amount', 0] } }
                                }
                            }
                        ],
                        cashInByDate: [
                            { $match: { orderStatus: { $ne: 'cancelled' } } },
                            {
                                $addFields: {
                                    effectivePayments: {
                                        $cond: [
                                            { $gt: [{ $size: { $ifNull: ['$payments', []] } }, 0] },
                                            '$payments',
                                            {
                                                $cond: [
                                                    {
                                                        $and: [
                                                            { $gt: [{ $ifNull: ['$paidAmount', 0] }, 0] },
                                                            { $ne: [{ $ifNull: ['$paymentMethod', 'Cash'] }, 'Exchange'] }
                                                        ]
                                                    },
                                                    [
                                                        {
                                                            method: { $ifNull: ['$paymentMethod', 'Cash'] },
                                                            amount: { $ifNull: ['$paidAmount', 0] },
                                                            date: '$dateObj'
                                                        }
                                                    ],
                                                    []
                                                ]
                                            }
                                        ]
                                    }
                                }
                            },
                            { $unwind: '$effectivePayments' },
                            {
                                $match: {
                                    'effectivePayments.method': { $ne: 'Exchange' },
                                    'effectivePayments.amount': { $gt: 0 }
                                }
                            },
                            {
                                $addFields: {
                                    payDateObj: {
                                        $ifNull: [
                                            {
                                                $convert: {
                                                    input: '$effectivePayments.date',
                                                    to: 'date',
                                                    onError: null,
                                                    onNull: null
                                                }
                                            },
                                            '$dateObj'
                                        ]
                                    }
                                }
                            },
                            {
                                $addFields: {
                                    payDateStr: {
                                        $dateToString: {
                                            format: '%Y-%m-%d',
                                            date: '$payDateObj',
                                            timezone: timeZone
                                        }
                                    }
                                }
                            },
                            { $match: { payDateStr: { $gte: profitWindowStart, $lte: todayStr } } },
                            {
                                $group: {
                                    _id: '$payDateStr',
                                    totalCashIn: { $sum: { $ifNull: ['$effectivePayments.amount', 0] } }
                                }
                            }
                        ],
                        todayProducts: [
                            { $match: { dateStr: todayStr } },
                            { $unwind: '$items' },
                            { $sort: { dateObj: -1 } },
                            {
                                $lookup: {
                                    from: 'products',
                                    let: {
                                        pId: {
                                            $convert: {
                                                input: '$items.productId',
                                                to: 'objectId',
                                                onError: null,
                                                onNull: null
                                            }
                                        }
                                    },
                                    pipeline: [
                                        { $match: { $expr: { $eq: ['$_id', '$$pId'] } } },
                                        { $project: { category: 1, image: 1, images: 1, variants: 1 } }
                                    ],
                                    as: 'prodInfo'
                                }
                            },
                            {
                                $project: {
                                    _id: 0,
                                    saleId: '$_id',
                                    productId: '$items.productId',
                                    name: '$items.name',
                                    brand: { $ifNull: ['$items.brand', ''] },
                                    category: {
                                        $ifNull: [
                                            '$items.category',
                                            { $arrayElemAt: ['$prodInfo.category', 0] },
                                            'General'
                                        ]
                                    },
                                    variantTitle: { $ifNull: ['$items.variantTitle', 'Standard'] },
                                    barcode: { $ifNull: ['$items.barcode', ''] },
                                    quantity: { $ifNull: ['$items.quantity', 1] },
                                    unitPrice: { $ifNull: ['$items.unitPrice', '$items.total', 0] },
                                    priceType: { $ifNull: ['$items.priceType', '$priceType'] },
                                    total: { $ifNull: ['$items.total', 0] },
                                    image: {
                                        $ifNull: [
                                            '$items.image',
                                            { $arrayElemAt: [{ $arrayElemAt: ['$prodInfo.images.url', 0] }, 0] },
                                            { $arrayElemAt: ['$prodInfo.image', 0] },
                                            { $arrayElemAt: ['$prodInfo.variants.image', 0] },
                                            ''
                                        ]
                                    },
                                    invoiceNo: '$invoiceNo',
                                    paymentMethod: { $ifNull: ['$paymentMethod', 'Cash'] },
                                    paymentStatus: { $ifNull: ['$paymentStatus', 'paid'] },
                                    time: {
                                        $dateToString: {
                                            format: '%H:%M',
                                            date: '$dateObj',
                                            timezone: timeZone
                                        }
                                    },
                                    saleDate: '$dateObj'
                                }
                            }
                        ],
                        trend: [
                            { $match: { dateStr: { $gte: startTrendStr, $lte: todayStr } } },
                            {
                                $group: {
                                    _id: '$dateStr',
                                    sales: { $sum: { $ifNull: ['$totalPayable', 0] } },
                                    collection: { $sum: { $ifNull: ['$paidAmount', 0] } },
                                    orders: { $sum: 1 },
                                    units: { $sum: { $ifNull: ['$totalCartItems', 1] } }
                                }
                            },
                            { $sort: { _id: 1 } }
                        ],
                        topProducts: [
                            { $unwind: '$items' },
                            {
                                $group: {
                                    _id: { $ifNull: ['$items.productId', '$items.name'] },
                                    productId: { $first: '$items.productId' },
                                    name: { $first: '$items.name' },
                                    brand: { $first: { $ifNull: ['$items.brand', ''] } },
                                    category: { $first: { $ifNull: ['$items.category', 'General'] } },
                                    image: { $first: { $ifNull: ['$items.image', ''] } },
                                    unitsSold: { $sum: { $ifNull: ['$items.quantity', 1] } },
                                    totalRevenue: {
                                        $sum: {
                                            $ifNull: [
                                                '$items.total',
                                                { $multiply: [{ $ifNull: ['$items.unitPrice', 0] }, { $ifNull: ['$items.quantity', 1] }] },
                                                0
                                            ]
                                        }
                                    }
                                }
                            },
                            { $sort: { totalRevenue: -1 } },
                            { $limit: 10 }
                        ],
                        recentInvoices: [
                            { $sort: { dateObj: -1 } },
                            { $limit: 10 },
                            {
                                $project: {
                                    _id: 1,
                                    invoiceNo: 1,
                                    customerName: { $ifNull: ['$customer.name', 'Walk-In Customer'] },
                                    customerPhone: { $ifNull: ['$customer.phone', ''] },
                                    date: '$dateObj',
                                    totalPayable: { $ifNull: ['$totalPayable', 0] },
                                    paidAmount: { $ifNull: ['$paidAmount', 0] },
                                    dueAmount: { $ifNull: ['$dueAmount', 0] },
                                    paymentMethod: { $ifNull: ['$paymentMethod', 'Cash'] },
                                    paymentStatus: { $ifNull: ['$paymentStatus', 'paid'] },
                                    orderStatus: { $ifNull: ['$orderStatus', 'completed'] },
                                    itemsCount: { $ifNull: ['$totalCartItems', 1] },
                                    itemSummary: {
                                        $reduce: {
                                            input: { $slice: [{ $ifNull: ['$items.name', []] }, 2] },
                                            initialValue: '',
                                            in: {
                                                $cond: [
                                                    { $eq: ['$$value', ''] },
                                                    '$$this',
                                                    { $concat: ['$$value', ', ', '$$this'] }
                                                ]
                                            }
                                        }
                                    }
                                }
                            }
                        ],
                        lifetimeSummary: [
                            {
                                $addFields: {
                                    saleCashIn: {
                                        $cond: [
                                            { $eq: ['$orderStatus', 'cancelled'] },
                                            0,
                                            {
                                                $cond: [
                                                    { $gt: [{ $size: { $ifNull: ['$payments', []] } }, 0] },
                                                    {
                                                        $sum: {
                                                            $map: {
                                                                input: {
                                                                    $filter: {
                                                                        input: '$payments',
                                                                        as: 'p',
                                                                        cond: {
                                                                            $and: [
                                                                                { $ne: ['$$p.method', 'Exchange'] },
                                                                                { $gt: [{ $ifNull: ['$$p.amount', 0] }, 0] }
                                                                            ]
                                                                        }
                                                                    }
                                                                },
                                                                as: 'cp',
                                                                in: { $ifNull: ['$$cp.amount', 0] }
                                                            }
                                                        }
                                                    },
                                                    {
                                                        $cond: [
                                                            { $ne: [{ $ifNull: ['$paymentMethod', 'Cash'] }, 'Exchange'] },
                                                            { $ifNull: ['$paidAmount', 0] },
                                                            0
                                                        ]
                                                    }
                                                ]
                                            }
                                        ]
                                    }
                                }
                            },
                            {
                                $group: {
                                    _id: null,
                                    totalRevenue: { $sum: { $ifNull: ['$totalPayable', 0] } },
                                    totalCollection: { $sum: '$saleCashIn' },
                                    totalDue: { $sum: { $ifNull: ['$dueAmount', 0] } },
                                    totalOrders: { $sum: 1 }
                                }
                            }
                        ],
                        profitSales: [
                            { $match: { dateStr: { $gte: profitWindowStart, $lte: todayStr } } },
                            {
                                $project: {
                                    _id: 0,
                                    dateStr: 1,
                                    totalPayable: { $ifNull: ['$totalPayable', 0] },
                                    deliveryFee: { $ifNull: ['$deliveryFee', 0] },
                                    refundAmount: { $ifNull: ['$refundAmount', 0] },
                                    totalCost: 1,
                                    grossProfit: 1,
                                    items: { $ifNull: ['$items', []] },
                                    returns: { $ifNull: ['$returns', []] }
                                }
                            }
                        ]
                    }
                }
            ]).toArray(),
            productCollection.aggregate([
                { $match: { status: { $ne: 'deleted' } } },
                {
                    $addFields: {
                        computedStock: {
                            $cond: [
                                { $isArray: '$variants' },
                                { $sum: '$variants.quantity' },
                                { $ifNull: ['$quantity', 0] }
                            ]
                        },
                        effectiveMinStock: { $ifNull: ['$minStockLevel', 5] },
                        // Extract first valid batch supplier name
                        firstBatchSupplierName: {
                            $arrayElemAt: [
                                {
                                    $filter: {
                                        input: {
                                            $reduce: {
                                                input: { $ifNull: ['$variants', []] },
                                                initialValue: [],
                                                in: {
                                                    $concatArrays: [
                                                        '$$value',
                                                        {
                                                            $map: {
                                                                input: { $ifNull: ['$$this.batches', []] },
                                                                as: 'b',
                                                                in: '$$b.supplierName'
                                                            }
                                                        }
                                                    ]
                                                }
                                            }
                                        },
                                        as: 'sn',
                                        cond: { $and: [{ $ne: ['$$sn', null] }, { $ne: ['$$sn', ''] }] }
                                    }
                                },
                                0
                            ]
                        }
                    }
                },
                {
                    $facet: {
                        alerts: [
                            {
                                $match: {
                                    $expr: { $lte: ['$computedStock', '$effectiveMinStock'] }
                                }
                            },
                            // Robust category lookup handling both string and ObjectId formats
                            {
                                $lookup: {
                                    from: 'categories',
                                    let: { catId: '$category' },
                                    pipeline: [
                                        {
                                            $match: {
                                                $expr: {
                                                    $or: [
                                                        { $eq: ['$_id', '$$catId'] },
                                                        { $eq: [{ $toString: '$_id' }, { $toString: '$$catId' }] },
                                                        { $eq: ['$name', '$$catId'] }
                                                    ]
                                                }
                                            }
                                        }
                                    ],
                                    as: 'categoryDoc'
                                }
                            },
                            {
                                $project: {
                                    _id: 0,
                                    productId: '$_id',
                                    name: 1,
                                    brand: { $ifNull: ['$brand', ''] },
                                    category: {
                                        $ifNull: [
                                            { $arrayElemAt: ['$categoryDoc.name', 0] },
                                            '$categoryName',
                                            'General'
                                        ]
                                    },
                                    stock: '$computedStock',
                                    minStockLevel: '$effectiveMinStock',
                                    status: {
                                        $cond: [
                                            { $lte: ['$computedStock', 0] },
                                            'OUT_OF_STOCK',
                                            'LOW_STOCK'
                                        ]
                                    },
                                    supplierName: {
                                        $ifNull: [
                                            '$firstBatchSupplierName',
                                            '$supplierName',
                                            '$supplier',
                                            'Primary Vendor'
                                        ]
                                    },
                                    image: {
                                        $ifNull: [
                                            { $arrayElemAt: ['$images.url', 0] },
                                            {
                                                $cond: [
                                                    { $eq: [{ $type: { $arrayElemAt: ['$images', 0] } }, 'string'] },
                                                    { $arrayElemAt: ['$images', 0] },
                                                    null
                                                ]
                                            },
                                            { $arrayElemAt: ['$variants.image', 0] },
                                            '$image',
                                            ''
                                        ]
                                    }
                                }
                            },
                            { $sort: { stock: 1 } },
                            { $limit: 10 }
                        ],
                        stockSummary: [
                            {
                                $group: {
                                    _id: null,
                                    totalCatalogProducts: { $sum: 1 },
                                    totalStockUnits: { $sum: '$computedStock' }
                                }
                            }
                        ]
                    }
                }
            ]).toArray(),
            categoryCollection.countDocuments(),
            supplierCollection.countDocuments(),
            returnCollection.aggregate([
                {
                    $facet: {
                        today: [
                            { $match: { returnDateStr: todayStr, sourceType: { $ne: 'purchase_warranty' } } },
                            {
                                $group: {
                                    _id: null,
                                    cashRefunded: { $sum: { $ifNull: ['$cashRefunded', 0] } },
                                    returnCredit: { $sum: { $ifNull: ['$refundCreditAmount', 0] } },
                                    returnedUnits: { $sum: { $ifNull: ['$quantity', 0] } },
                                    returnProfitDelta: { $sum: { $ifNull: ['$returnProfitDelta', 0] } }
                                }
                            }
                        ],
                        yesterday: [
                            { $match: { returnDateStr: yesterdayStr, sourceType: { $ne: 'purchase_warranty' } } },
                            {
                                $group: {
                                    _id: null,
                                    cashRefunded: { $sum: { $ifNull: ['$cashRefunded', 0] } },
                                    returnCredit: { $sum: { $ifNull: ['$refundCreditAmount', 0] } },
                                    returnedUnits: { $sum: { $ifNull: ['$quantity', 0] } },
                                    returnProfitDelta: { $sum: { $ifNull: ['$returnProfitDelta', 0] } }
                                }
                            }
                        ],
                        windowReturns: [
                            { $match: { returnDateStr: { $gte: profitWindowStart, $lte: todayStr }, sourceType: { $ne: 'purchase_warranty' } } },
                            {
                                $group: {
                                    _id: '$returnDateStr',
                                    cashRefunded: { $sum: { $ifNull: ['$cashRefunded', 0] } },
                                    returnProfitDelta: { $sum: { $ifNull: ['$returnProfitDelta', 0] } },
                                    returnedUnits: { $sum: { $ifNull: ['$quantity', 0] } }
                                }
                            }
                        ],
                        windowResolutions: [
                            {
                                $match: {
                                    'supplierResolution.resolvedDateStr': {
                                        $gte: profitWindowStart,
                                        $lte: todayStr
                                    }
                                }
                            },
                            {
                                $group: {
                                    _id: '$supplierResolution.resolvedDateStr',
                                    resolutionProfitDelta: { $sum: { $ifNull: ['$resolutionProfitDelta', 0] } }
                                }
                            }
                        ],
                        lifetime: [
                            {
                                $group: {
                                    _id: null,
                                    lifetimeRefund: { $sum: { $ifNull: ['$cashRefunded', 0] } },
                                    lifetimeReturnCredit: { $sum: { $ifNull: ['$refundCreditAmount', 0] } },
                                    pendingSupplierUnits: {
                                        $sum: {
                                            $cond: [
                                                { $in: ['$status', ['pending_supplier_return', 'sent_to_supplier']] },
                                                { $ifNull: ['$pendingQuantity', '$quantity'] },
                                                0
                                            ]
                                        }
                                    }
                                }
                            }
                        ],
                        byProduct: [
                            { $match: { customerAction: { $ne: 'replace' }, sourceType: { $ne: 'purchase_warranty' } } },
                            {
                                $group: {
                                    _id: '$productIdStr',
                                    returnedUnits: { $sum: { $ifNull: ['$quantity', 0] } },
                                    refundedRevenue: { $sum: { $ifNull: ['$refundCreditAmount', 0] } }
                                }
                            }
                        ]
                    }
                }
            ]).toArray()
        ]);

        const sFacet = salesAggResult[0] || {};
        const pFacet = productAggResult[0] || {};
        const rFacet = returnAggResult?.[0] || {};

        const todayReturnData = rFacet.today?.[0] || {
            cashRefunded: 0,
            returnCredit: 0,
            returnedUnits: 0,
            returnProfitDelta: 0
        };
        const yesterdayReturnData = rFacet.yesterday?.[0] || {
            cashRefunded: 0,
            returnCredit: 0,
            returnedUnits: 0,
            returnProfitDelta: 0
        };
        const todayRefund = round2(todayReturnData.cashRefunded || 0);
        const todayReturnCredit = round2(todayReturnData.returnCredit || 0);
        const todayReturnedUnits = Number(todayReturnData.returnedUnits) || 0;
        const yesterdayRefund = round2(yesterdayReturnData.cashRefunded || 0);

        const windowReturnsMap = new Map(
            (rFacet.windowReturns || []).map((r) => [r._id, r])
        );
        const windowResolutionsMap = new Map(
            (rFacet.windowResolutions || []).map((r) => [r._id, r])
        );

        // 3. Process Tier 1: Today vs Yesterday
        const todayData = sFacet.today?.[0] || { totalSales: 0, totalCollection: 0, totalDue: 0, soldUnits: 0, itemsList: [] };
        const yesterdayData = sFacet.yesterday?.[0] || { totalSales: 0, totalCollection: 0, totalDue: 0, soldUnits: 0, itemsList: [] };

        const cashInByDateMap = new Map(
            (sFacet.cashInByDate || []).map((row) => [row._id, round2(row.totalCashIn)])
        );

        const todaySales = todayData.totalSales;
        const todayCashIn = cashInByDateMap.get(todayStr) || 0;
        const todayCollection = round2(todayCashIn - todayRefund);
        const soldUnits = todayData.soldUnits;
        const todayProducts = sFacet.todayProducts || [];

        // Count unique products sold today
        const uniqueProductsSold = new Set(
            todayProducts.map(p => (p.productId ? p.productId.toString() : p.name))
        ).size;

        // Due recovery calculation (from due-collection entries in sale.payments matched by payment date)
        const dueRecoveryMap = new Map(
            (sFacet.dueRecovery || []).map((row) => [row._id, round2(row.totalAmount)])
        );
        const todayDueCollection = dueRecoveryMap.get(todayStr) || 0;
        const yesterdayDueCollection = dueRecoveryMap.get(yesterdayStr) || 0;

        const yesterdaySales = yesterdayData.totalSales;
        const yesterdayCashIn = cashInByDateMap.get(yesterdayStr) || 0;
        const yesterdayCollection = round2(yesterdayCashIn - yesterdayRefund);
        const yesterdaySoldUnits = yesterdayData.soldUnits;
        const yesterdayUniqueProductsSold = (yesterdayData.itemsList || [])
            .flat()
            .filter(Boolean)
            .reduce((set, it) => set.add(it.productId ? it.productId.toString() : it.name), new Set())
            .size;

        // Percentage change calculator (+/- vs yesterday)
        const calcPercentageChange = (current, previous) => {
            if (!previous || previous === 0) {
                if (!current || current === 0) return { change: 0, direction: 'flat', formatted: '0%', raw: 0 };
                if (current < 0) return { change: 100, direction: 'down', formatted: '-100%', raw: -100 };
                return { change: 100, direction: 'up', formatted: '+100%', raw: 100 };
            }
            const diff = ((current - previous) / Math.abs(previous)) * 100;
            const rounded = Math.round(diff * 10) / 10;
            const direction = rounded > 0 ? 'up' : rounded < 0 ? 'down' : 'flat';
            const formatted = (rounded > 0 ? '+' : '') + rounded + '%';
            return { change: Math.abs(rounded), direction, formatted, raw: rounded };
        };

        // 3b. Calculate Realized Profit (uses saved item costPrice with batch purchasePrice fallback for historical sales)
        const profitSales = sFacet.profitSales || [];
        const hasSavedUnitCost = (it) =>
            it && it.costPrice !== undefined && it.costPrice !== null && Number.isFinite(Number(it.costPrice));
        const hasSavedTotalCost = (it) =>
            it && it.totalCost !== undefined && it.totalCost !== null && Number.isFinite(Number(it.totalCost));

        const missingProdIds = [
            ...new Set(
                profitSales
                    .flatMap((s) => (Array.isArray(s.items) ? s.items : []))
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

        const resolveItemCost = (item, useFullSoldQty = false) => {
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
                (prod.variants.length === 1 ? prod.variants[0] : prod.variants[0]);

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

        let todayProfit = 0;
        let todayCost = 0;
        let yesterdayProfit = 0;
        const trendProfitMap = new Map();

        for (const sale of profitSales) {
            const items = Array.isArray(sale.items) ? sale.items : [];
            const saleReturns = Array.isArray(sale.returns) ? sale.returns : [];
            const usesNewReturnEngine =
                (Number(sale.refundAmount) || 0) === 0 ||
                saleReturns.length === 0 ||
                saleReturns.some((r) => r && r.newReturnEngine === true);

            // When using the new return engine, Sale Day books Initial Sale Profit (frozen),
            // while Return Day & Supplier Resolution Day book their exact profit deltas!
            const netRevenue = usesNewReturnEngine
                ? Math.round(
                      Math.max(0, (Number(sale.totalPayable) || 0) - (Number(sale.deliveryFee) || 0))
                  )
                : Math.round(
                      Math.max(
                          0,
                          (Number(sale.totalPayable) || 0) -
                              (Number(sale.deliveryFee) || 0) -
                              (Number(sale.refundAmount) || 0)
                      )
                  );
            const saleCost = Math.round(
                items.reduce((sum, it) => sum + resolveItemCost(it, usesNewReturnEngine), 0)
            );
            const saleProfit = Math.round(netRevenue - saleCost);

            if (sale.dateStr === todayStr) {
                todayProfit = Math.round(todayProfit + saleProfit);
                todayCost = Math.round(todayCost + saleCost);
            }
            if (sale.dateStr === yesterdayStr) {
                yesterdayProfit = Math.round(yesterdayProfit + saleProfit);
            }
            if (sale.dateStr >= startTrendStr && sale.dateStr <= todayStr) {
                trendProfitMap.set(sale.dateStr, Math.round((trendProfitMap.get(sale.dateStr) || 0) + saleProfit));
            }
        }

        // Apply Return-Date & Supplier-Resolution-Date profit adjustments so historical closed days never shift
        for (const [dStr, rRow] of windowReturnsMap.entries()) {
            const delta = Math.round(Number(rRow.returnProfitDelta) || 0);
            if (dStr === todayStr) todayProfit = Math.round(todayProfit + delta);
            if (dStr === yesterdayStr) yesterdayProfit = Math.round(yesterdayProfit + delta);
            if (dStr >= startTrendStr && dStr <= todayStr) {
                trendProfitMap.set(dStr, Math.round((trendProfitMap.get(dStr) || 0) + delta));
            }
        }
        for (const [dStr, resRow] of windowResolutionsMap.entries()) {
            const delta = Math.round(Number(resRow.resolutionProfitDelta) || 0);
            if (dStr === todayStr) todayProfit = Math.round(todayProfit + delta);
            if (dStr === yesterdayStr) yesterdayProfit = Math.round(yesterdayProfit + delta);
            if (dStr >= startTrendStr && dStr <= todayStr) {
                trendProfitMap.set(dStr, Math.round((trendProfitMap.get(dStr) || 0) + delta));
            }
        }

        const todayProfitMargin = todaySales > 0 ? Math.round((todayProfit / todaySales) * 1000) / 10 : 0;

        // 4. Process Tier 2: Sales Velocity Trend (complete array without missing days)
        const trendMap = new Map((sFacet.trend || []).map(t => [t._id, t]));
        const points = [];
        let trendTotalRevenue = 0;
        let trendTotalRefund = 0;
        let trendTotalProfit = 0;
        let trendTotalOrders = 0;
        let peakDay = { date: '', label: '', sales: 0 };

        for (let i = daysCount - 1; i >= 0; i--) {
            const dObj = new Date(Date.UTC(tY, tM - 1, tD - i, 12, 0, 0));
            const dStr = dObj.toLocaleDateString('en-CA', { timeZone });
            const label = dObj.toLocaleDateString('en-US', { month: 'short', day: '2-digit', timeZone });
            const dayName = dObj.toLocaleDateString('en-US', { weekday: 'short', timeZone });
            const match = trendMap.get(dStr);
            const retMatch = windowReturnsMap.get(dStr);
            const sales = match ? match.sales : 0;
            const refund = retMatch ? round2(retMatch.cashRefunded || 0) : 0;
            const collection = round2((cashInByDateMap.get(dStr) || 0) - refund);
            const profit = trendProfitMap.get(dStr) || 0;
            const orders = match ? match.orders : 0;
            const units = match ? match.units : 0;

            trendTotalRevenue += sales;
            trendTotalRefund = round2(trendTotalRefund + refund);
            trendTotalProfit = Math.round(trendTotalProfit + profit);
            trendTotalOrders += orders;
            if (sales >= peakDay.sales) {
                peakDay = { date: dStr, label, sales };
            }

            points.push({
                date: dStr,
                label,
                dayName,
                sales,
                collection,
                refund,
                profit,
                orders,
                units
            });
        }

        // 5. Process Tier 3: Overall Leaderboard & Inventory Alerts
        const lifetimeTotal = sFacet.lifetimeSummary?.[0]?.totalRevenue || 0;
        const lifetimeReturnStats = rFacet.lifetime?.[0] || {
            lifetimeRefund: 0,
            lifetimeReturnCredit: 0,
            pendingSupplierUnits: 0
        };
        const returnedByProductMap = new Map(
            (rFacet.byProduct || []).map((b) => [String(b._id || ''), b])
        );
        const topSellingProducts = (sFacet.topProducts || [])
            .map((p) => {
                const pidKey = p.productId ? String(p.productId) : '';
                const retInfo = pidKey ? returnedByProductMap.get(pidKey) : null;
                const netUnits = Math.max(0, (Number(p.unitsSold) || 0) - (Number(retInfo?.returnedUnits) || 0));
                const netRev = Math.max(0, round2((Number(p.totalRevenue) || 0) - (Number(retInfo?.refundedRevenue) || 0)));
                return {
                    ...p,
                    unitsSold: netUnits,
                    totalRevenue: netRev
                };
            })
            .filter((p) => p.unitsSold > 0 || p.totalRevenue > 0)
            .sort((a, b) => b.totalRevenue - a.totalRevenue)
            .slice(0, 10)
            .map((p, idx) => ({
                rank: idx + 1,
                ...p,
                revenueShare: lifetimeTotal > 0 ? Math.round((p.totalRevenue / lifetimeTotal) * 1000) / 10 : 0
            }));

        const alerts = pFacet.alerts || [];
        const outOfStockCount = alerts.filter(a => a.status === 'OUT_OF_STOCK').length;
        const lowStockCount = alerts.filter(a => a.status === 'LOW_STOCK').length;

        // Prepared Store Summary mapped for both naming conventions
        const lifetimeRefund = round2(lifetimeReturnStats.lifetimeRefund || 0);
        const lifetimeNetCollection = round2((sFacet.lifetimeSummary?.[0]?.totalCollection || 0) - lifetimeRefund);
        const storeSummaryData = {
            catalogProducts: pFacet.stockSummary?.[0]?.totalCatalogProducts || 0,
            warehouseUnits: pFacet.stockSummary?.[0]?.totalStockUnits || 0,
            totalCatalogProducts: pFacet.stockSummary?.[0]?.totalCatalogProducts || 0,
            totalStockUnits: pFacet.stockSummary?.[0]?.totalStockUnits || 0,
            totalCategories: categoryCount || 0,
            totalSuppliers: supplierCount || 0,
            lifetimeRevenue: lifetimeTotal,
            lifetimeCollection: lifetimeNetCollection,
            lifetimePaid: lifetimeNetCollection,
            lifetimeDue: sFacet.lifetimeSummary?.[0]?.totalDue || 0,
            lifetimeRefund,
            pendingSupplierUnits: Number(lifetimeReturnStats.pendingSupplierUnits) || 0,
            lifetimeOrders: sFacet.lifetimeSummary?.[0]?.totalOrders || 0
        };

        // Prepared Sales Trend with summary sub-object
        const trendProfitMargin = trendTotalRevenue > 0 ? Math.round((trendTotalProfit / trendTotalRevenue) * 1000) / 10 : 0;
        const salesTrendData = {
            days: daysCount,
            timeframe: `Last ${daysCount} Days`,
            totalRevenue: trendTotalRevenue,
            totalRefund: trendTotalRefund,
            totalProfit: trendTotalProfit,
            dailyAverage: Math.round(trendTotalRevenue / daysCount),
            dailyAvgProfit: Math.round(trendTotalProfit / daysCount),
            profitMargin: trendProfitMargin,
            totalOrders: trendTotalOrders,
            peakDay,
            summary: {
                totalRevenue: trendTotalRevenue,
                totalRefund: trendTotalRefund,
                totalProfit: trendTotalProfit,
                dailyAverage: Math.round(trendTotalRevenue / daysCount),
                dailyAvgProfit: Math.round(trendTotalProfit / daysCount),
                profitMargin: trendProfitMargin,
                totalOrders: trendTotalOrders,
                peakDay
            },
            points
        };

        res.send({
            success: true,
            timeZone,
            date: todayStr,
            todayStats: {
                todaySales,
                todayRefund,
                todayReturnCredit,
                todayReturnedUnits,
                todayProfit,
                todayCost,
                profitMargin: todayProfitMargin,
                todayCollection,
                dueCollection: todayDueCollection,
                soldUnits,
                uniqueProductsSold,
                yesterdaySales,
                yesterdayRefund,
                yesterdayProfit,
                yesterdayCollection,
                yesterdayDueCollection,
                yesterdaySoldUnits,
                yesterdayUniqueProductsSold,
                percentageChanges: {
                    sales: calcPercentageChange(todaySales, yesterdaySales),
                    refund: calcPercentageChange(todayRefund, yesterdayRefund),
                    profit: calcPercentageChange(todayProfit, yesterdayProfit),
                    collection: calcPercentageChange(todayCollection, yesterdayCollection),
                    dueCollection: calcPercentageChange(todayDueCollection, yesterdayDueCollection),
                    soldUnits: calcPercentageChange(soldUnits, yesterdaySoldUnits),
                    uniqueProductsSold: calcPercentageChange(uniqueProductsSold, yesterdayUniqueProductsSold)
                }
            },
            salesTrend: salesTrendData,
            todaySoldProducts: {
                summary: {
                    totalUnitsSold: soldUnits,
                    uniqueProductLines: uniqueProductsSold,
                    totalRevenue: todaySales
                },
                items: todayProducts,
                products: todayProducts
            },
            // Exposed directly for frontend top-level access
            topSellingProducts,
            recentInvoices: sFacet.recentInvoices || [],
            actionRequired: alerts,
            storeSummary: storeSummaryData,

            // Retained under overall for complete backward compatibility
            overall: {
                topSellingProducts,
                recentInvoices: sFacet.recentInvoices || [],
                actionRequired: {
                    totalAlerts: alerts.length,
                    outOfStockCount,
                    lowStockCount,
                    alerts
                },
                storeSummary: storeSummaryData
            }
        });
    } catch (err) {
        console.error("Error generating overview stats via aggregation:", err);
        res.status(500).send({
            success: false,
            message: "Failed to generate overview statistics",
            error: err.message
        });
    }
};

module.exports = {
    getOverview
};
