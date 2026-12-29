const { ObjectId } = require('mongodb');
const { getCollections } = require('../../config/db');
const { getDhakaDateStr, buildDhakaDateRange } = require('../../utils/dateRange');

const normalizePaidBy = (raw) => {
    if (!raw || typeof raw !== 'object') {
        return { id: null, name: 'System', email: '' };
    }
    return {
        id: String(raw.id || '').trim() || null,
        name: String(raw.name || '').trim().slice(0, 120) || 'System',
        email: String(raw.email || '').trim().slice(0, 160) || ''
    };
};

const getSupplierPayments = async (req, res) => {
    const { supplierPaymentCollection } = getCollections();

    try {
        const {
            search,
            supplierId,
            paymentMethod,
            type,
            startDate,
            endDate,
            page,
            limit,
            sortBy,
            sortOrder
        } = req.query;

        const andConditions = [];

        if (startDate || endDate) {
            const dateRange = buildDhakaDateRange(startDate, endDate);
            if (dateRange) {
                andConditions.push({ paymentDate: dateRange });
            }
        }

        if (type && type !== 'all') {
            if (type === 'due_payments') {
                andConditions.push({ type: { $in: ['due_payment_single', 'due_payment_fifo'] } });
            } else {
                andConditions.push({ type });
            }
        }

        if (paymentMethod && paymentMethod !== 'all') {
            const escapedMethod = String(paymentMethod).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            andConditions.push({ paymentMethod: new RegExp(`^${escapedMethod}$`, 'i') });
        }

        if (supplierId && supplierId !== 'all') {
            const supOr = [{ supplierId: String(supplierId) }];
            if (ObjectId.isValid(supplierId)) {
                supOr.push({ supplierId: new ObjectId(supplierId) });
            }
            const escapedSup = String(supplierId).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            supOr.push({ supplierName: new RegExp(`^${escapedSup}$`, 'i') });
            andConditions.push({ $or: supOr });
        }

        if (search && String(search).trim()) {
            const clean = String(search).trim();
            const regex = new RegExp(clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
            andConditions.push({
                $or: [
                    { voucherNo: regex },
                    { supplierName: regex },
                    { supplierPhone: regex },
                    { note: regex },
                    { paymentMethod: regex },
                    { 'paidBy.name': regex },
                    { 'allocations.invoiceNo': regex },
                    { 'allocations.productName': regex },
                    { 'allocations.paymentId': regex }
                ]
            });
        }

        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.max(1, Math.min(200, parseInt(limit, 10) || 20));
        const skipNum = (pageNum - 1) * limitNum;

        const allowedSortFields = ['paymentDate', 'createdAt', 'totalAmount', 'voucherNo'];
        const sortField = allowedSortFields.includes(sortBy) ? sortBy : 'paymentDate';
        const sortDirection = sortOrder === 'asc' ? 1 : -1;
        const sortObj =
            sortField === 'createdAt'
                ? { createdAt: sortDirection, _id: sortDirection }
                : { [sortField]: sortDirection, createdAt: -1, _id: -1 };

        const matchStage = andConditions.length > 0 ? [{ $match: { $and: andConditions } }] : [];

        const todayStr = getDhakaDateStr();
        const todayRange = buildDhakaDateRange(todayStr, todayStr);

        const [facetResult, overallResult] = await Promise.all([
            supplierPaymentCollection
                .aggregate([
                    ...matchStage,
                    {
                        $facet: {
                            summary: [
                                {
                                    $group: {
                                        _id: null,
                                        totalVouchers: { $sum: 1 },
                                        totalAmount: { $sum: { $ifNull: ['$totalAmount', 0] } }
                                    }
                                },
                                {
                                    $project: {
                                        _id: 0,
                                        totalVouchers: 1,
                                        totalAmount: { $round: ['$totalAmount', 2] }
                                    }
                                }
                            ],
                            byMethod: [
                                {
                                    $group: {
                                        _id: { $ifNull: ['$paymentMethod', 'Cash'] },
                                        count: { $sum: 1 },
                                        totalAmount: { $sum: { $ifNull: ['$totalAmount', 0] } }
                                    }
                                },
                                {
                                    $project: {
                                        _id: 0,
                                        method: '$_id',
                                        count: 1,
                                        totalAmount: { $round: ['$totalAmount', 2] }
                                    }
                                },
                                { $sort: { totalAmount: -1 } }
                            ],
                            payments: [
                                { $sort: sortObj },
                                { $skip: skipNum },
                                { $limit: limitNum }
                            ]
                        }
                    }
                ])
                .toArray(),
            supplierPaymentCollection
                .aggregate([
                    {
                        $facet: {
                            lifetime: [
                                {
                                    $group: {
                                        _id: null,
                                        totalVouchers: { $sum: 1 },
                                        totalAmount: { $sum: { $ifNull: ['$totalAmount', 0] } }
                                    }
                                },
                                {
                                    $project: {
                                        _id: 0,
                                        totalVouchers: 1,
                                        totalAmount: { $round: ['$totalAmount', 2] }
                                    }
                                }
                            ],
                            today: [
                                { $match: todayRange ? { paymentDate: todayRange } : {} },
                                {
                                    $group: {
                                        _id: null,
                                        todayCount: { $sum: 1 },
                                        todayAmount: { $sum: { $ifNull: ['$totalAmount', 0] } }
                                    }
                                },
                                {
                                    $project: {
                                        _id: 0,
                                        todayCount: 1,
                                        todayAmount: { $round: ['$todayAmount', 2] }
                                    }
                                }
                            ]
                        }
                    }
                ])
                .toArray()
        ]);

        const facetData = facetResult[0] || {};
        const filteredSummary = facetData.summary?.[0] || { totalVouchers: 0, totalAmount: 0 };
        const filteredStats = {
            ...filteredSummary,
            byMethod: facetData.byMethod || []
        };

        const ovFacet = overallResult[0] || {};
        const ovLifetime = ovFacet.lifetime?.[0] || { totalVouchers: 0, totalAmount: 0 };
        const ovToday = ovFacet.today?.[0] || { todayCount: 0, todayAmount: 0 };
        const overallStats = {
            totalVouchers: ovLifetime.totalVouchers,
            totalAmount: ovLifetime.totalAmount,
            todayCount: ovToday.todayCount,
            todayAmount: ovToday.todayAmount
        };

        const totalCount = filteredStats.totalVouchers;
        const totalPages = Math.ceil(totalCount / limitNum) || 1;

        res.send({
            success: true,
            payments: facetData.payments || [],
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
        console.error('Error fetching supplier payments:', err);
        res.status(500).send({
            success: false,
            message: 'Failed to fetch supplier payment history',
            error: err.message
        });
    }
};

const getSupplierPaymentById = async (req, res) => {
    const { supplierPaymentCollection } = getCollections();

    try {
        const id = String(req.params.id || '').trim();
        if (!id) {
            return res.status(400).send({ success: false, message: 'Voucher ID is required' });
        }

        const orQuery = [{ voucherNo: id }];
        if (ObjectId.isValid(id)) {
            orQuery.push({ _id: new ObjectId(id) });
        }

        const voucher = await supplierPaymentCollection.findOne({ $or: orQuery });
        if (!voucher) {
            return res.status(404).send({ success: false, message: 'Supplier payment voucher not found' });
        }

        res.send({ success: true, voucher });
    } catch (err) {
        console.error('Error fetching supplier payment voucher:', err);
        res.status(500).send({ success: false, message: 'Failed to fetch voucher details' });
    }
};

module.exports = {
    normalizePaidBy,
    getSupplierPayments,
    getSupplierPaymentById
};
