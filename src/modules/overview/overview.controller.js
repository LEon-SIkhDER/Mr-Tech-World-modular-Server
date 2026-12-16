const { ObjectId } = require('mongodb');
const { getCollections } = require('../../config/db');

const getOverview = async (req, res) => {
    const { categoryCollection, productCollection, supplierCollection, salesCollection } = getCollections();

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

        // 2. High-Performance Parallel MongoDB Aggregations
        const [salesAggResult, productAggResult, categoryCount, supplierCount] = await Promise.all([
            salesCollection.aggregate([
                {
                    $addFields: {
                        dateObj: { $toDate: { $ifNull: ['$createdAt', '$saleDate'] } },
                        dateStr: {
                            $dateToString: {
                                format: '%Y-%m-%d',
                                date: { $toDate: { $ifNull: ['$createdAt', '$saleDate'] } },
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
                                    itemsList: { $push: '$items' },
                                    duePaymentsList: { $push: '$duePayments' }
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
                                    itemsList: { $push: '$items' },
                                    duePaymentsList: { $push: '$duePayments' }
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
                                $group: {
                                    _id: null,
                                    totalRevenue: { $sum: { $ifNull: ['$totalPayable', 0] } },
                                    totalCollection: { $sum: { $ifNull: ['$paidAmount', 0] } },
                                    totalDue: { $sum: { $ifNull: ['$dueAmount', 0] } },
                                    totalOrders: { $sum: 1 }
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
            supplierCollection.countDocuments()
        ]);

        const sFacet = salesAggResult[0] || {};
        const pFacet = productAggResult[0] || {};

        // 3. Process Tier 1: Today vs Yesterday
        const todayData = sFacet.today?.[0] || { totalSales: 0, totalCollection: 0, totalDue: 0, soldUnits: 0, itemsList: [] };
        const yesterdayData = sFacet.yesterday?.[0] || { totalSales: 0, totalCollection: 0, totalDue: 0, soldUnits: 0, itemsList: [] };

        const todaySales = todayData.totalSales;
        const todayCollection = todayData.totalCollection;
        const soldUnits = todayData.soldUnits;
        const todayProducts = sFacet.todayProducts || [];

        // Count unique products sold today
        const uniqueProductsSold = new Set(
            todayProducts.map(p => (p.productId ? p.productId.toString() : p.name))
        ).size;

        // Due collection calculation
        let todayDueCollection = 0;
        if (Array.isArray(todayData.duePaymentsList)) {
            todayData.duePaymentsList.flat().forEach(dp => {
                if (dp && dp.amount) todayDueCollection += Number(dp.amount) || 0;
            });
        }

        let yesterdayDueCollection = 0;
        if (Array.isArray(yesterdayData.duePaymentsList)) {
            yesterdayData.duePaymentsList.flat().forEach(dp => {
                if (dp && dp.amount) yesterdayDueCollection += Number(dp.amount) || 0;
            });
        }

        const yesterdaySales = yesterdayData.totalSales;
        const yesterdayCollection = yesterdayData.totalCollection;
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
                return { change: 100, direction: 'up', formatted: '+100%', raw: 100 };
            }
            const diff = ((current - previous) / previous) * 100;
            const rounded = Math.round(diff * 10) / 10;
            const direction = rounded > 0 ? 'up' : rounded < 0 ? 'down' : 'flat';
            const formatted = (rounded > 0 ? '+' : '') + rounded + '%';
            return { change: Math.abs(rounded), direction, formatted, raw: rounded };
        };

        // 4. Process Tier 2: Sales Velocity Trend (complete array without missing days)
        const trendMap = new Map((sFacet.trend || []).map(t => [t._id, t]));
        const points = [];
        let trendTotalRevenue = 0;
        let trendTotalOrders = 0;
        let peakDay = { date: '', label: '', sales: 0 };

        for (let i = daysCount - 1; i >= 0; i--) {
            const dObj = new Date(Date.UTC(tY, tM - 1, tD - i, 12, 0, 0));
            const dStr = dObj.toLocaleDateString('en-CA', { timeZone });
            const label = dObj.toLocaleDateString('en-US', { month: 'short', day: '2-digit', timeZone });
            const dayName = dObj.toLocaleDateString('en-US', { weekday: 'short', timeZone });
            const match = trendMap.get(dStr);
            const sales = match ? match.sales : 0;
            const collection = match ? match.collection : 0;
            const orders = match ? match.orders : 0;
            const units = match ? match.units : 0;

            trendTotalRevenue += sales;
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
                orders,
                units
            });
        }

        // 5. Process Tier 3: Overall Leaderboard & Inventory Alerts
        const lifetimeTotal = sFacet.lifetimeSummary?.[0]?.totalRevenue || 0;
        const topSellingProducts = (sFacet.topProducts || []).map((p, idx) => ({
            rank: idx + 1,
            ...p,
            revenueShare: lifetimeTotal > 0 ? Math.round((p.totalRevenue / lifetimeTotal) * 1000) / 10 : 0
        }));

        const alerts = pFacet.alerts || [];
        const outOfStockCount = alerts.filter(a => a.status === 'OUT_OF_STOCK').length;
        const lowStockCount = alerts.filter(a => a.status === 'LOW_STOCK').length;

        // Prepared Store Summary mapped for both naming conventions
        const storeSummaryData = {
            catalogProducts: pFacet.stockSummary?.[0]?.totalCatalogProducts || 0,
            warehouseUnits: pFacet.stockSummary?.[0]?.totalStockUnits || 0,
            totalCatalogProducts: pFacet.stockSummary?.[0]?.totalCatalogProducts || 0,
            totalStockUnits: pFacet.stockSummary?.[0]?.totalStockUnits || 0,
            totalCategories: categoryCount || 0,
            totalSuppliers: supplierCount || 0,
            lifetimeRevenue: lifetimeTotal,
            lifetimeCollection: sFacet.lifetimeSummary?.[0]?.totalCollection || 0,
            lifetimePaid: sFacet.lifetimeSummary?.[0]?.totalCollection || 0,
            lifetimeDue: sFacet.lifetimeSummary?.[0]?.totalDue || 0,
            lifetimeOrders: sFacet.lifetimeSummary?.[0]?.totalOrders || 0
        };

        // Prepared Sales Trend with summary sub-object
        const salesTrendData = {
            days: daysCount,
            timeframe: `Last ${daysCount} Days`,
            totalRevenue: trendTotalRevenue,
            dailyAverage: Math.round(trendTotalRevenue / daysCount),
            totalOrders: trendTotalOrders,
            peakDay,
            summary: {
                totalRevenue: trendTotalRevenue,
                dailyAverage: Math.round(trendTotalRevenue / daysCount),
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
                todayCollection,
                dueCollection: todayDueCollection,
                soldUnits,
                uniqueProductsSold,
                yesterdaySales,
                yesterdayCollection,
                yesterdayDueCollection,
                yesterdaySoldUnits,
                yesterdayUniqueProductsSold,
                percentageChanges: {
                    sales: calcPercentageChange(todaySales, yesterdaySales),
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
