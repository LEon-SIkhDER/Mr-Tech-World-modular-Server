const { ObjectId } = require('mongodb');
const crypto = require('crypto');
const { getClient, getCollections } = require('../../config/db');
const { buildDhakaDateRange } = require('../../utils/dateRange');

const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

const ALLOWED_PAYMENT_METHODS = [
    "Cash",
    "bKash",
    "Nagad",
    "Card",
    "Rocket",
    "Bank Transfer",
    "Others"
];

function normalizeRetailerName(raw) {
    return String(raw || '').trim().replace(/\s+/g, ' ');
}

function escapeRegex(str) {
    return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isReservedWalkInName(nameLower) {
    return !nameLower || nameLower === 'walk-in customer' || nameLower === 'walk in customer';
}

function formatRetailerCode(num) {
    return `R${String(Math.max(1, Number(num) || 1)).padStart(5, '0')}`;
}

async function getMaxRetailerCodeNumber(retailerCollection) {
    const codedDocs = await retailerCollection
        .find(
            { retailerCode: { $type: 'string', $ne: '' } },
            { projection: { retailerCode: 1 } }
        )
        .toArray();
    let maxNum = 0;
    for (const d of codedDocs) {
        const m = /^R(\d+)$/i.exec(String(d.retailerCode || '').trim());
        if (m) {
            const n = Number(m[1]);
            if (Number.isFinite(n) && n > maxNum) maxNum = n;
        }
    }
    return maxNum;
}

async function generateNextRetailerCode(retailerCollection) {
    let candidateNum = (await getMaxRetailerCodeNumber(retailerCollection)) + 1;
    while (true) {
        const candidate = formatRetailerCode(candidateNum);
        const existing = await retailerCollection.findOne(
            { retailerCode: candidate },
            { projection: { _id: 1 } }
        );
        if (!existing) return candidate;
        candidateNum += 1;
    }
}

async function ensureAllRetailerCodes(retailerCollection) {
    const missing = await retailerCollection
        .find(
            {
                $or: [
                    { retailerCode: { $exists: false } },
                    { retailerCode: null },
                    { retailerCode: '' }
                ]
            },
            { projection: { _id: 1 } }
        )
        .sort({ createdAt: 1, _id: 1 })
        .toArray();

    if (missing.length === 0) return;

    let nextNum = (await getMaxRetailerCodeNumber(retailerCollection)) + 1;
    const ops = missing.map((doc) => {
        const code = formatRetailerCode(nextNum);
        nextNum += 1;
        return {
            updateOne: {
                filter: {
                    _id: doc._id,
                    $or: [
                        { retailerCode: { $exists: false } },
                        { retailerCode: null },
                        { retailerCode: '' }
                    ]
                },
                update: { $set: { retailerCode: code } }
            }
        };
    });

    if (ops.length > 0) {
        await retailerCollection.bulkWrite(ops, { ordered: false });
    }
}

function buildRetailSaleMatchForName(canonicalName) {
    const clean = normalizeRetailerName(canonicalName);
    const exactNameRegex = new RegExp(`^\\s*${escapeRegex(clean)}\\s*$`, 'i');
    return {
        $and: [
            { $or: [{ priceType: 'retailPrice' }, { 'items.priceType': 'retailPrice' }] },
            { 'customer.name': exactNameRegex }
        ]
    };
}

function computeSaleFinancialMetrics(sale) {
    const isCancelled = String(sale?.orderStatus || '').toLowerCase() === 'cancelled';
    if (isCancelled) {
        return {
            isCancelled: true,
            grossSales: 0,
            returnCredit: 0,
            cashRefunded: 0,
            dueAdjusted: 0,
            netSales: 0,
            grossCollected: 0,
            netCollected: 0,
            dueAmount: 0,
            units: 0
        };
    }

    const grossSales = round2(Math.max(0, Number(sale?.totalPayable) || 0));
    const returnCredit = round2(Math.max(0, Number(sale?.refundAmount) || 0));
    const netSales = round2(Math.max(0, grossSales - returnCredit));

    const payments = Array.isArray(sale?.payments) ? sale.payments : [];
    let grossCollected = 0;
    if (payments.length > 0) {
        grossCollected = round2(
            payments.reduce((sum, p) => {
                if (!p || p.method === 'Exchange') return sum;
                return sum + (Number(p.amount) || 0);
            }, 0)
        );
    } else {
        grossCollected = round2(
            sale?.paymentMethod !== 'Exchange'
                ? (Number(sale?.paidAmount) || 0)
                : (Number(sale?.cashPaid) || 0)
        );
    }

    const cashRefunded = sale?.cashRefunded !== undefined && sale?.cashRefunded !== null
        ? round2(Math.max(0, Number(sale.cashRefunded) || 0))
        : returnCredit;
    const dueAdjusted = round2(Math.max(0, returnCredit - cashRefunded));
    const netCollected = round2(Math.max(0, grossCollected - cashRefunded));
    const dueAmount = round2(Math.max(0, Number(sale?.dueAmount) || 0));

    const items = Array.isArray(sale?.items) ? sale.items : [];
    const units = Math.max(
        0,
        Number(sale?.totalCartItems) ||
            items.reduce((sum, it) => sum + (Number(it?.quantity) || 0), 0)
    );

    return {
        isCancelled: false,
        grossSales,
        returnCredit,
        cashRefunded,
        dueAdjusted,
        netSales,
        grossCollected,
        netCollected,
        dueAmount,
        units
    };
}

async function generateSalePaymentId(salesCollection, localSet = new Set()) {
    const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    while (true) {
        let code = '';
        for (let i = 0; i < 5; i++) {
            code += chars[crypto.randomInt(0, chars.length)];
        }
        const candidateId = `PAY-${code}`;
        if (localSet.has(candidateId)) continue;

        const existing = await salesCollection.findOne(
            { "payments.paymentId": candidateId },
            { projection: { _id: 1 } }
        );
        if (!existing) {
            localSet.add(candidateId);
            return candidateId;
        }
    }
}

async function syncRetailersFromExistingSales(salesCollection, retailerCollection) {
    try {
        const distinctFromSales = await salesCollection.aggregate([
            {
                $match: {
                    $or: [{ priceType: 'retailPrice' }, { 'items.priceType': 'retailPrice' }],
                    orderStatus: { $ne: 'cancelled' },
                    'customer.name': { $type: 'string', $ne: '' }
                }
            },
            {
                $project: {
                    cleanName: { $trim: { input: '$customer.name' } },
                    phone: { $ifNull: ['$customer.phone', ''] },
                    saleDate: { $ifNull: ['$saleDate', '$createdAt'] }
                }
            },
            {
                $match: {
                    cleanName: { $ne: '' }
                }
            },
            {
                $group: {
                    _id: { $toLower: '$cleanName' },
                    firstName: { $first: '$cleanName' },
                    firstPhone: { $max: '$phone' },
                    earliestDate: { $min: '$saleDate' }
                }
            }
        ]).toArray();

        if (!distinctFromSales.length) return;

        const candidates = distinctFromSales
            .map((row) => {
                const name = normalizeRetailerName(row.firstName);
                const nameLower = name.toLowerCase();
                return {
                    name,
                    nameLower,
                    phone: String(row.firstPhone || '').trim(),
                    earliestDate: row.earliestDate
                };
            })
            .filter((c) => !isReservedWalkInName(c.nameLower));

        if (!candidates.length) return;

        const existingDocs = await retailerCollection
            .find(
                { nameLower: { $in: candidates.map((c) => c.nameLower) } },
                { projection: { nameLower: 1 } }
            )
            .toArray();
        const existingSet = new Set(existingDocs.map((d) => d.nameLower));

        const now = new Date();
        const toInsert = [];
        const seenInBatch = new Set();
        let nextCodeNum = (await getMaxRetailerCodeNumber(retailerCollection)) + 1;

        for (const c of candidates) {
            if (existingSet.has(c.nameLower) || seenInBatch.has(c.nameLower)) continue;
            seenInBatch.add(c.nameLower);
            const createdAt = c.earliestDate ? new Date(c.earliestDate) : now;
            toInsert.push({
                name: c.name,
                nameLower: c.nameLower,
                retailerCode: formatRetailerCode(nextCodeNum),
                phone: c.phone,
                address: '',
                notes: '',
                createdAt: Number.isNaN(createdAt.getTime()) ? now : createdAt,
                updatedAt: now
            });
            nextCodeNum += 1;
        }

        if (toInsert.length > 0) {
            await retailerCollection.insertMany(toInsert, { ordered: false }).catch((err) => {
                if (err?.code !== 11000 && !Array.isArray(err?.writeErrors)) {
                    throw err;
                }
            });
        }
        await ensureAllRetailerCodes(retailerCollection);
    } catch (err) {
        console.error("Error syncing retailers from existing retail sales:", err);
    }
}

const getRetailerNames = async (req, res) => {
    const { retailerCollection, salesCollection } = getCollections();

    try {
        await syncRetailersFromExistingSales(salesCollection, retailerCollection);

        const searchQuery = String(req.query.search || req.query.q || '').trim();
        const query = {};
        if (searchQuery) {
            const regex = new RegExp(escapeRegex(searchQuery), 'i');
            query.$or = [{ name: regex }, { phone: regex }, { retailerCode: regex }];
        }

        const result = await retailerCollection
            .find(query, { projection: { _id: 1, name: 1, phone: 1, retailerCode: 1 } })
            .sort({ nameLower: 1, name: 1 })
            .toArray();

        res.send(result);
    } catch (err) {
        console.error("Error fetching retailer names:", err);
        res.status(500).send({ message: "Failed to fetch retailer names" });
    }
};

const ensureRetailer = async (req, res) => {
    const { retailerCollection } = getCollections();

    try {
        const cleanName = normalizeRetailerName(req.body?.name);
        const nameLower = cleanName.toLowerCase();

        if (!cleanName || isReservedWalkInName(nameLower)) {
            return res.status(400).send({
                success: false,
                message: "Please provide a valid retailer name"
            });
        }

        const cleanPhone = String(req.body?.phone || '').trim();
        const cleanAddress = String(req.body?.address || '').trim();
        const cleanNotes = String(req.body?.notes || '').trim();
        const now = new Date();

        const existing = await retailerCollection.findOne({ nameLower });
        if (existing) {
            const patch = {};
            if (!existing.retailerCode) {
                patch.retailerCode = await generateNextRetailerCode(retailerCollection);
            }
            if (!existing.phone && cleanPhone) patch.phone = cleanPhone;
            if (!existing.address && cleanAddress) patch.address = cleanAddress;
            if (!existing.notes && cleanNotes) patch.notes = cleanNotes;

            if (Object.keys(patch).length > 0) {
                patch.updatedAt = now;
                await retailerCollection.updateOne({ _id: existing._id }, { $set: patch });
                return res.send({
                    success: true,
                    created: false,
                    retailer: { ...existing, ...patch }
                });
            }

            return res.send({
                success: true,
                created: false,
                retailer: existing
            });
        }

        const retailerCode = await generateNextRetailerCode(retailerCollection);
        const doc = {
            name: cleanName,
            nameLower,
            retailerCode,
            phone: cleanPhone,
            address: cleanAddress,
            notes: cleanNotes,
            createdAt: now,
            updatedAt: now
        };

        try {
            const insertRes = await retailerCollection.insertOne(doc);
            return res.send({
                success: true,
                created: true,
                retailer: { ...doc, _id: insertRes.insertedId }
            });
        } catch (insertErr) {
            if (insertErr?.code === 11000) {
                const raced = await retailerCollection.findOne({ nameLower });
                if (raced) {
                    return res.send({
                        success: true,
                        created: false,
                        retailer: raced
                    });
                }
            }
            throw insertErr;
        }
    } catch (err) {
        console.error("Error ensuring retailer:", err);
        res.status(500).send({ success: false, message: "Failed to save retailer" });
    }
};

const createRetailer = async (req, res) => {
    const { retailerCollection } = getCollections();

    try {
        const cleanName = normalizeRetailerName(req.body?.name);
        const nameLower = cleanName.toLowerCase();

        if (!cleanName || isReservedWalkInName(nameLower)) {
            return res.status(400).send({
                success: false,
                message: "Please provide a valid retailer name"
            });
        }

        const existing = await retailerCollection.findOne({ nameLower });
        if (existing) {
            return res.status(409).send({
                success: false,
                message: `Retailer "${existing.name}" already exists`
            });
        }

        const now = new Date();
        const retailerCode = await generateNextRetailerCode(retailerCollection);
        const doc = {
            name: cleanName,
            nameLower,
            retailerCode,
            phone: String(req.body?.phone || '').trim(),
            address: String(req.body?.address || '').trim(),
            notes: String(req.body?.notes || '').trim(),
            createdAt: now,
            updatedAt: now
        };

        const result = await retailerCollection.insertOne(doc);
        res.send({
            success: true,
            insertedId: result.insertedId,
            retailer: { ...doc, _id: result.insertedId }
        });
    } catch (err) {
        if (err?.code === 11000) {
            return res.status(409).send({
                success: false,
                message: "A retailer with this name already exists"
            });
        }
        console.error("Error creating retailer:", err);
        res.status(500).send({ success: false, message: "Failed to create retailer" });
    }
};

const getRetailers = async (req, res) => {
    const { retailerCollection, salesCollection } = getCollections();

    try {
        await syncRetailersFromExistingSales(salesCollection, retailerCollection);

        const searchQuery = String(req.query.search || req.query.q || '').trim().toLowerCase();
        const dueFilter = String(req.query.dueFilter || 'all').trim().toLowerCase();
        const sortBy = String(req.query.sortBy || 'dueDesc').trim();

        const [allRetailers, retailSales] = await Promise.all([
            retailerCollection.find({}).sort({ createdAt: -1 }).toArray(),
            salesCollection
                .find(
                    {
                        $or: [{ priceType: 'retailPrice' }, { 'items.priceType': 'retailPrice' }],
                        orderStatus: { $ne: 'cancelled' }
                    },
                    {
                        projection: {
                            _id: 1,
                            customer: 1,
                            totalPayable: 1,
                            paidAmount: 1,
                            cashPaid: 1,
                            paymentMethod: 1,
                            payments: 1,
                            dueAmount: 1,
                            refundAmount: 1,
                            cashRefunded: 1,
                            totalCartItems: 1,
                            'items.quantity': 1,
                            orderStatus: 1,
                            saleDate: 1,
                            createdAt: 1
                        }
                    }
                )
                .toArray()
        ]);

        const statsByNameLower = new Map();
        for (const sale of retailSales) {
            const nameLower = normalizeRetailerName(sale.customer?.name).toLowerCase();
            if (isReservedWalkInName(nameLower)) continue;

            const m = computeSaleFinancialMetrics(sale);
            if (m.isCancelled) continue;

            let bucket = statsByNameLower.get(nameLower);
            if (!bucket) {
                bucket = {
                    totalOrders: 0,
                    dueOrdersCount: 0,
                    totalUnits: 0,
                    grossSales: 0,
                    totalReturnCredit: 0,
                    netSales: 0,
                    netCollected: 0,
                    totalDue: 0,
                    lastSaleDate: null
                };
                statsByNameLower.set(nameLower, bucket);
            }

            bucket.totalOrders += 1;
            if (m.dueAmount > 0) bucket.dueOrdersCount += 1;
            bucket.totalUnits += m.units;
            bucket.grossSales = round2(bucket.grossSales + m.grossSales);
            bucket.totalReturnCredit = round2(bucket.totalReturnCredit + m.returnCredit);
            bucket.netSales = round2(bucket.netSales + m.netSales);
            bucket.netCollected = round2(bucket.netCollected + m.netCollected);
            bucket.totalDue = round2(bucket.totalDue + m.dueAmount);

            const saleDt = new Date(sale.saleDate || sale.createdAt || 0);
            if (!Number.isNaN(saleDt.getTime())) {
                if (!bucket.lastSaleDate || saleDt > bucket.lastSaleDate) {
                    bucket.lastSaleDate = saleDt;
                }
            }
        }

        const enriched = allRetailers.map((r) => {
            const key = r.nameLower || normalizeRetailerName(r.name).toLowerCase();
            const st = statsByNameLower.get(key) || {
                totalOrders: 0,
                dueOrdersCount: 0,
                totalUnits: 0,
                grossSales: 0,
                totalReturnCredit: 0,
                netSales: 0,
                netCollected: 0,
                totalDue: 0,
                lastSaleDate: null
            };
            return {
                ...r,
                ...st
            };
        });

        const buildSummary = (list) => {
            const out = {
                totalRetailers: list.length,
                activeRetailers: 0,
                retailersWithDue: 0,
                totalOrders: 0,
                grossSales: 0,
                totalReturnCredit: 0,
                netSales: 0,
                netCollected: 0,
                totalDue: 0
            };
            for (const item of list) {
                if (item.totalOrders > 0) out.activeRetailers += 1;
                if (item.totalDue > 0) out.retailersWithDue += 1;
                out.totalOrders += item.totalOrders;
                out.grossSales = round2(out.grossSales + item.grossSales);
                out.totalReturnCredit = round2(out.totalReturnCredit + item.totalReturnCredit);
                out.netSales = round2(out.netSales + item.netSales);
                out.netCollected = round2(out.netCollected + item.netCollected);
                out.totalDue = round2(out.totalDue + item.totalDue);
            }
            return out;
        };

        const summary = buildSummary(enriched);

        let filtered = enriched;
        if (searchQuery) {
            filtered = filtered.filter((r) =>
                `${r.name || ''} ${r.retailerCode || ''} ${r.phone || ''} ${r.address || ''} ${r.notes || ''}`
                    .toLowerCase()
                    .includes(searchQuery)
            );
        }

        if (dueFilter === 'due') {
            filtered = filtered.filter((r) => r.totalDue > 0);
        } else if (dueFilter === 'settled') {
            filtered = filtered.filter((r) => r.totalDue <= 0);
        }

        const sorted = [...filtered].sort((a, b) => {
            switch (sortBy) {
                case 'salesDesc':
                    return (b.netSales - a.netSales) || (b.totalDue - a.totalDue) || a.name.localeCompare(b.name);
                case 'recent': {
                    const ta = a.lastSaleDate ? new Date(a.lastSaleDate).getTime() : 0;
                    const tb = b.lastSaleDate ? new Date(b.lastSaleDate).getTime() : 0;
                    return (tb - ta) || a.name.localeCompare(b.name);
                }
                case 'nameAsc':
                    return a.name.localeCompare(b.name);
                case 'dueDesc':
                default:
                    return (b.totalDue - a.totalDue) || (b.netSales - a.netSales) || a.name.localeCompare(b.name);
            }
        });

        const filteredSummary = buildSummary(sorted);

        res.send({
            success: true,
            retailers: sorted,
            summary,
            filteredSummary
        });
    } catch (err) {
        console.error("Error fetching retailers:", err);
        res.status(500).send({ success: false, message: "Failed to fetch retailers" });
    }
};

const getRetailerDetails = async (req, res) => {
    const { retailerCollection, salesCollection } = getCollections();

    try {
        const id = String(req.params.id || '').trim();
        if (!ObjectId.isValid(id)) {
            return res.status(400).send({ success: false, message: "Invalid retailer ID format" });
        }

        let retailer = await retailerCollection.findOne({ _id: new ObjectId(id) });
        if (!retailer) {
            return res.status(404).send({ success: false, message: "Retailer not found" });
        }
        if (!retailer.retailerCode) {
            await ensureAllRetailerCodes(retailerCollection);
            retailer = (await retailerCollection.findOne({ _id: new ObjectId(id) })) || retailer;
        }

        const searchQuery = String(req.query.search || '').trim().toLowerCase();
        const paymentStatusFilter = String(req.query.paymentStatus || 'all').trim().toLowerCase();
        const startDate = String(req.query.startDate || '').trim();
        const endDate = String(req.query.endDate || '').trim();
        const dateRange = (startDate || endDate) ? buildDhakaDateRange(startDate, endDate) : null;

        const allSalesAsc = await salesCollection
            .find(buildRetailSaleMatchForName(retailer.name))
            .sort({ saleDate: 1, createdAt: 1, _id: 1 })
            .toArray();

        const lifetimeStats = {
            totalOrders: 0,
            dueOrdersCount: 0,
            totalUnits: 0,
            grossSales: 0,
            totalReturnCredit: 0,
            totalCashRefunded: 0,
            totalDueAdjusted: 0,
            netSales: 0,
            netCollected: 0,
            totalDue: 0,
            firstSaleDate: null,
            lastSaleDate: null
        };

        const rawLedgerEvents = [];
        const allPayments = [];
        const unpaidSales = [];

        for (const sale of allSalesAsc) {
            const m = computeSaleFinancialMetrics(sale);
            if (m.isCancelled) continue;

            const saleDt = new Date(sale.saleDate || sale.createdAt || Date.now());
            lifetimeStats.totalOrders += 1;
            if (m.dueAmount > 0) {
                lifetimeStats.dueOrdersCount += 1;
                unpaidSales.push({
                    _id: sale._id,
                    invoiceNo: sale.invoiceNo || '',
                    saleDate: sale.saleDate || sale.createdAt,
                    totalPayable: m.grossSales,
                    paidAmount: round2(Number(sale.paidAmount) || 0),
                    dueAmount: m.dueAmount,
                    paymentMethod: sale.paymentMethod || 'Cash',
                    totalCartItems: m.units,
                    itemsSummary: (Array.isArray(sale.items) ? sale.items : [])
                        .map((it) => `${it.name || 'Item'}${it.quantity > 1 ? ` ×${it.quantity}` : ''}`)
                        .slice(0, 3)
                        .join(', ')
                });
            }

            lifetimeStats.totalUnits += m.units;
            lifetimeStats.grossSales = round2(lifetimeStats.grossSales + m.grossSales);
            lifetimeStats.totalReturnCredit = round2(lifetimeStats.totalReturnCredit + m.returnCredit);
            lifetimeStats.totalCashRefunded = round2(lifetimeStats.totalCashRefunded + m.cashRefunded);
            lifetimeStats.totalDueAdjusted = round2(lifetimeStats.totalDueAdjusted + m.dueAdjusted);
            lifetimeStats.netSales = round2(lifetimeStats.netSales + m.netSales);
            lifetimeStats.netCollected = round2(lifetimeStats.netCollected + m.netCollected);
            lifetimeStats.totalDue = round2(lifetimeStats.totalDue + m.dueAmount);

            if (!Number.isNaN(saleDt.getTime())) {
                if (!lifetimeStats.firstSaleDate || saleDt < lifetimeStats.firstSaleDate) {
                    lifetimeStats.firstSaleDate = saleDt;
                }
                if (!lifetimeStats.lastSaleDate || saleDt > lifetimeStats.lastSaleDate) {
                    lifetimeStats.lastSaleDate = saleDt;
                }
            }

            const items = Array.isArray(sale.items) ? sale.items : [];
            const itemsSummary = items
                .map((it) => `${it.name || 'Product'}${it.variantTitle ? ` (${it.variantTitle})` : ''}${Number(it.quantity) > 1 ? ` ×${it.quantity}` : ''}`)
                .join(', ');

            const payments = Array.isArray(sale.payments) ? sale.payments : [];
            let initialPaidTotal = 0;
            let exchangeOffset = 0;

            if (payments.length > 0) {
                for (let pIdx = 0; pIdx < payments.length; pIdx++) {
                    const p = payments[pIdx];
                    if (!p) continue;
                    const pAmt = round2(Math.max(0, Number(p.amount) || 0));
                    if (pAmt <= 0) continue;

                    if (p.method === 'Exchange') {
                        exchangeOffset = round2(exchangeOffset + pAmt);
                        continue;
                    }

                    const isDueCollection =
                        p.type === 'due_collection' ||
                        (p.remainingDue !== undefined && p.remainingDue !== null);

                    const pDate = p.date ? new Date(p.date) : saleDt;
                    const safePDate = Number.isNaN(pDate.getTime()) ? saleDt : pDate;

                    allPayments.push({
                        id: `${sale._id}-${p.paymentId || pIdx}`,
                        paymentId: p.paymentId || `PAY-${pIdx + 1}`,
                        saleId: sale._id,
                        invoiceNo: sale.invoiceNo || '',
                        type: isDueCollection ? 'due_collection' : 'initial_payment',
                        method: p.method || sale.paymentMethod || 'Cash',
                        amount: pAmt,
                        date: safePDate,
                        note: p.note || (isDueCollection ? 'Due payment collected' : 'Payment upon sale'),
                        remainingDue: p.remainingDue !== undefined && p.remainingDue !== null
                            ? round2(Number(p.remainingDue))
                            : null
                    });

                    if (isDueCollection) {
                        rawLedgerEvents.push({
                            id: `due-${sale._id}-${p.paymentId || pIdx}`,
                            entryType: 'due_collection',
                            typeOrder: 3,
                            date: safePDate,
                            saleId: sale._id,
                            invoiceNo: sale.invoiceNo || '',
                            reference: p.paymentId || sale.invoiceNo || '',
                            method: p.method || 'Cash',
                            note: p.note || 'Due payment collected',
                            description: `Due collected via ${p.method || 'Cash'}`,
                            debit: 0,
                            credit: pAmt,
                            netDelta: round2(-pAmt),
                            remainingInvoiceDue: p.remainingDue !== undefined && p.remainingDue !== null
                                ? round2(Number(p.remainingDue))
                                : null,
                            searchText: `${sale.invoiceNo || ''} ${p.paymentId || ''} ${p.method || ''} ${p.note || ''}`.toLowerCase()
                        });
                    } else {
                        initialPaidTotal = round2(initialPaidTotal + pAmt);
                    }
                }
            } else {
                initialPaidTotal = m.grossCollected;
                if (initialPaidTotal > 0) {
                    allPayments.push({
                        id: `${sale._id}-initial`,
                        paymentId: 'INITIAL',
                        saleId: sale._id,
                        invoiceNo: sale.invoiceNo || '',
                        type: 'initial_payment',
                        method: sale.paymentMethod || 'Cash',
                        amount: initialPaidTotal,
                        date: saleDt,
                        note: 'Payment upon sale',
                        remainingDue: m.dueAmount
                    });
                }
            }

            const initialCreditOffset = round2(initialPaidTotal + exchangeOffset);
            const saleSearchText = [
                sale.invoiceNo || '',
                sale.paymentMethod || '',
                sale.note || '',
                ...items.map((it) => `${it.name || ''} ${it.brand || ''} ${it.model || ''} ${it.variantTitle || ''} ${it.barcode || ''} ${(it.imeis || []).map((im) => `${im.imei1 || ''} ${im.imei2 || ''}`).join(' ')}`)
            ].join(' ').toLowerCase();

            rawLedgerEvents.push({
                id: `sale-${sale._id}`,
                entryType: 'sale',
                typeOrder: 1,
                date: saleDt,
                saleId: sale._id,
                invoiceNo: sale.invoiceNo || '',
                reference: sale.invoiceNo || '',
                method: sale.paymentMethod || 'Cash',
                units: m.units,
                itemsSummary,
                description: itemsSummary || 'Retail Sale Invoice',
                billedAmount: m.grossSales,
                paidOnSale: initialPaidTotal,
                debit: m.grossSales,
                credit: initialCreditOffset,
                netDelta: round2(m.grossSales - initialCreditOffset),
                paymentStatus: sale.paymentStatus || (m.dueAmount === 0 ? 'paid' : 'due'),
                searchText: saleSearchText
            });

            const saleReturns = Array.isArray(sale.returns) ? sale.returns : [];
            for (let rIdx = 0; rIdx < saleReturns.length; rIdx++) {
                const ret = saleReturns[rIdx];
                if (!ret) continue;
                const rDate = new Date(ret.returnDate || ret.date || sale.updatedAt || saleDt);
                const safeRDate = Number.isNaN(rDate.getTime()) ? saleDt : rDate;
                const customerAction = String(ret.customerAction || 'refund').toLowerCase();
                const refundCreditAmt = round2(Math.max(0, Number(ret.refundCreditAmount ?? ret.refundAmount) || 0));
                const rDueAdjusted = ret.dueAdjusted !== undefined && ret.dueAdjusted !== null
                    ? round2(Math.max(0, Number(ret.dueAdjusted) || 0))
                    : 0;
                const rCashRefunded = ret.cashRefunded !== undefined && ret.cashRefunded !== null
                    ? round2(Math.max(0, Number(ret.cashRefunded) || 0))
                    : 0;

                const retItemsText = (Array.isArray(ret.items) ? ret.items : [])
                    .map((it) => `${it.name || 'Item'}${Number(it.quantity) > 1 ? ` ×${it.quantity}` : ''}`)
                    .join(', ');

                rawLedgerEvents.push({
                    id: `ret-${sale._id}-${ret.returnNo || ret.returnId || rIdx}`,
                    entryType: 'return',
                    typeOrder: 2,
                    date: safeRDate,
                    saleId: sale._id,
                    invoiceNo: sale.invoiceNo || '',
                    reference: ret.returnNo || ret.returnId || sale.invoiceNo || '',
                    customerAction,
                    refundCreditAmount: refundCreditAmt,
                    dueAdjusted: rDueAdjusted,
                    cashRefunded: rCashRefunded,
                    reason: ret.reason || '',
                    description: customerAction === 'replace'
                        ? `Warranty replacement${retItemsText ? `: ${retItemsText}` : ''}`
                        : `Sale return${retItemsText ? `: ${retItemsText}` : ''}`,
                    debit: 0,
                    credit: rDueAdjusted,
                    netDelta: round2(-rDueAdjusted),
                    searchText: `${sale.invoiceNo || ''} ${ret.returnNo || ''} ${ret.reason || ''} ${retItemsText}`.toLowerCase()
                });
            }
        }

        // Chronological running due balance across all retailer events
        rawLedgerEvents.sort((a, b) => {
            const diff = new Date(a.date).getTime() - new Date(b.date).getTime();
            if (diff !== 0) return diff;
            return a.typeOrder - b.typeOrder;
        });

        let runningDue = 0;
        const ledgerWithBalance = rawLedgerEvents.map((ev) => {
            runningDue = round2(Math.max(0, runningDue + ev.netDelta));
            return {
                ...ev,
                runningDue
            };
        });

        const matchesDateRange = (d) => {
            if (!dateRange) return true;
            const dt = new Date(d);
            if (Number.isNaN(dt.getTime())) return false;
            if (dateRange.$gte && dt < dateRange.$gte) return false;
            if (dateRange.$lt && dt >= dateRange.$lt) return false;
            return true;
        };

        // Filter sales list (newest first)
        const filteredSales = allSalesAsc
            .filter((sale) => {
                if (String(sale.orderStatus || '').toLowerCase() === 'cancelled') return false;
                if (!matchesDateRange(sale.saleDate || sale.createdAt)) return false;

                const dueAmt = round2(Math.max(0, Number(sale.dueAmount) || 0));
                if (paymentStatusFilter === 'due' && dueAmt <= 0) return false;
                if (paymentStatusFilter === 'paid' && dueAmt > 0) return false;

                if (searchQuery) {
                    const items = Array.isArray(sale.items) ? sale.items : [];
                    const hay = [
                        sale.invoiceNo || '',
                        sale.paymentMethod || '',
                        sale.note || '',
                        ...items.map((it) => `${it.name || ''} ${it.brand || ''} ${it.model || ''} ${it.variantTitle || ''} ${it.barcode || ''} ${(it.imeis || []).map((im) => `${im.imei1 || ''} ${im.imei2 || ''}`).join(' ')}`)
                    ].join(' ').toLowerCase();
                    if (!hay.includes(searchQuery)) return false;
                }
                return true;
            })
            .reverse();

        const filteredSalesIdSet = new Set(filteredSales.map((s) => String(s._id)));

        const filteredStats = {
            totalOrders: 0,
            dueOrdersCount: 0,
            totalUnits: 0,
            grossSales: 0,
            totalReturnCredit: 0,
            totalCashRefunded: 0,
            totalDueAdjusted: 0,
            netSales: 0,
            netCollected: 0,
            totalDue: 0
        };

        for (const sale of filteredSales) {
            const m = computeSaleFinancialMetrics(sale);
            filteredStats.totalOrders += 1;
            if (m.dueAmount > 0) filteredStats.dueOrdersCount += 1;
            filteredStats.totalUnits += m.units;
            filteredStats.grossSales = round2(filteredStats.grossSales + m.grossSales);
            filteredStats.totalReturnCredit = round2(filteredStats.totalReturnCredit + m.returnCredit);
            filteredStats.totalCashRefunded = round2(filteredStats.totalCashRefunded + m.cashRefunded);
            filteredStats.totalDueAdjusted = round2(filteredStats.totalDueAdjusted + m.dueAdjusted);
            filteredStats.netSales = round2(filteredStats.netSales + m.netSales);
            filteredStats.netCollected = round2(filteredStats.netCollected + m.netCollected);
            filteredStats.totalDue = round2(filteredStats.totalDue + m.dueAmount);
        }

        const filteredLedger = ledgerWithBalance
            .filter((ev) => {
                if (!matchesDateRange(ev.date)) return false;
                if (paymentStatusFilter !== 'all' && !filteredSalesIdSet.has(String(ev.saleId))) {
                    return false;
                }
                if (searchQuery && !ev.searchText.includes(searchQuery)) {
                    return false;
                }
                return true;
            })
            .map((ev) => {
                const rest = { ...ev };
                delete rest.searchText;
                delete rest.typeOrder;
                return rest;
            });

        const filteredPayments = allPayments
            .filter((p) => {
                if (!matchesDateRange(p.date)) return false;
                if (paymentStatusFilter !== 'all' && !filteredSalesIdSet.has(String(p.saleId))) {
                    return false;
                }
                if (searchQuery) {
                    const hay = `${p.invoiceNo || ''} ${p.paymentId || ''} ${p.method || ''} ${p.note || ''}`.toLowerCase();
                    if (!hay.includes(searchQuery)) return false;
                }
                return true;
            })
            .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

        const isFiltered = Boolean(searchQuery || startDate || endDate || paymentStatusFilter !== 'all');

        res.send({
            success: true,
            retailer,
            lifetimeStats,
            filteredStats,
            isFiltered,
            unpaidSales,
            sales: filteredSales,
            ledger: filteredLedger,
            payments: filteredPayments
        });
    } catch (err) {
        console.error("Error fetching retailer details:", err);
        res.status(500).send({ success: false, message: "Failed to fetch retailer details" });
    }
};

const updateRetailer = async (req, res) => {
    const { retailerCollection, salesCollection, returnCollection } = getCollections();

    try {
        const id = String(req.params.id || '').trim();
        if (!ObjectId.isValid(id)) {
            return res.status(400).send({ success: false, message: "Invalid retailer ID format" });
        }

        const objId = new ObjectId(id);
        const existing = await retailerCollection.findOne({ _id: objId });
        if (!existing) {
            return res.status(404).send({ success: false, message: "Retailer not found" });
        }

        const cleanName = normalizeRetailerName(req.body?.name);
        const nextNameLower = cleanName.toLowerCase();
        if (!cleanName || isReservedWalkInName(nextNameLower)) {
            return res.status(400).send({
                success: false,
                message: "Please provide a valid retailer name"
            });
        }

        const conflict = await retailerCollection.findOne({
            _id: { $ne: objId },
            nameLower: nextNameLower
        });
        if (conflict) {
            return res.status(409).send({
                success: false,
                message: `Another retailer named "${conflict.name}" already exists`
            });
        }

        const now = new Date();
        const updateDoc = {
            name: cleanName,
            nameLower: nextNameLower,
            phone: String(req.body?.phone || '').trim(),
            address: String(req.body?.address || '').trim(),
            notes: String(req.body?.notes || '').trim(),
            updatedAt: now
        };

        const result = await retailerCollection.updateOne({ _id: objId }, { $set: updateDoc });

        if (existing.name && existing.name !== cleanName) {
            const saleMatch = buildRetailSaleMatchForName(existing.name);
            const affectedSales = await salesCollection
                .find(saleMatch, { projection: { _id: 1 } })
                .toArray();
            const affectedIds = affectedSales.map((s) => s._id);

            await salesCollection.updateMany(saleMatch, {
                $set: { "customer.name": cleanName }
            });

            if (affectedIds.length > 0 && returnCollection) {
                await returnCollection
                    .updateMany(
                        { saleId: { $in: affectedIds } },
                        { $set: { "customer.name": cleanName } }
                    )
                    .catch((err) => console.error("Error syncing return retailer name:", err));
            }
        }

        res.send({
            success: true,
            acknowledged: result.acknowledged,
            matchedCount: result.matchedCount,
            retailer: { ...existing, ...updateDoc }
        });
    } catch (err) {
        if (err?.code === 11000) {
            return res.status(409).send({
                success: false,
                message: "A retailer with this name already exists"
            });
        }
        console.error("Error updating retailer:", err);
        res.status(500).send({ success: false, message: "Failed to update retailer" });
    }
};

const deleteRetailer = async (req, res) => {
    const { retailerCollection, salesCollection } = getCollections();

    try {
        const id = String(req.params.id || '').trim();
        if (!ObjectId.isValid(id)) {
            return res.status(400).send({ success: false, message: "Invalid retailer ID format" });
        }

        const objId = new ObjectId(id);
        const retailer = await retailerCollection.findOne({ _id: objId });
        if (!retailer) {
            return res.status(404).send({ success: false, message: "Retailer not found" });
        }

        const salesCount = await salesCollection.countDocuments(buildRetailSaleMatchForName(retailer.name));
        if (salesCount > 0) {
            return res.status(400).send({
                success: false,
                message: `Cannot delete retailer: ${salesCount} retail invoice(s) are linked to "${retailer.name}".`
            });
        }

        const result = await retailerCollection.deleteOne({ _id: objId });
        res.send({
            success: true,
            acknowledged: result.acknowledged,
            deletedCount: result.deletedCount
        });
    } catch (err) {
        console.error("Error deleting retailer:", err);
        res.status(500).send({ success: false, message: "Failed to delete retailer" });
    }
};

const collectRetailerDue = async (req, res) => {
    const { retailerCollection, salesCollection } = getCollections();

    try {
        const id = String(req.params.id || '').trim();
        if (!ObjectId.isValid(id)) {
            return res.status(400).send({ success: false, message: "Invalid retailer ID format" });
        }

        let retailer = await retailerCollection.findOne({ _id: new ObjectId(id) });
        if (!retailer) {
            return res.status(404).send({ success: false, message: "Retailer not found" });
        }
        if (!retailer.retailerCode) {
            await ensureAllRetailerCodes(retailerCollection);
            retailer = (await retailerCollection.findOne({ _id: new ObjectId(id) })) || retailer;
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

        const requestedMethod = String(req.body?.paymentMethod || 'Cash').trim();
        const matchedMethod = ALLOWED_PAYMENT_METHODS.find(
            (m) => m.toLowerCase() === requestedMethod.toLowerCase()
        );
        const paymentMethod = matchedMethod || requestedMethod || "Cash";
        const note = String(req.body?.note || '').trim().slice(0, 300) || "Retailer due payment (FIFO)";
        const now = new Date();

        const saleMatch = buildRetailSaleMatchForName(retailer.name);
        const candidateSales = await salesCollection
            .find({
                $and: [
                    saleMatch,
                    { orderStatus: { $ne: 'cancelled' } },
                    { dueAmount: { $gt: 0 } }
                ]
            })
            .sort({ saleDate: 1, createdAt: 1, _id: 1 })
            .toArray();

        const unpaid = candidateSales
            .map((sale) => ({
                sale,
                currentDue: round2(Math.max(0, Number(sale.dueAmount) || 0)),
                existingPaid: round2(Math.max(0, Number(sale.paidAmount) || 0))
            }))
            .filter((item) => item.currentDue > 0);

        const totalRetailerDue = round2(unpaid.reduce((sum, item) => sum + item.currentDue, 0));
        if (totalRetailerDue <= 0) {
            return res.status(400).send({
                success: false,
                message: "This retailer has no remaining due balance"
            });
        }

        if (amount > totalRetailerDue + 0.005) {
            return res.status(400).send({
                success: false,
                message: `Payment amount cannot exceed retailer's total due (${totalRetailerDue})`
            });
        }

        let remainingToAllocate = round2(Math.min(amount, totalRetailerDue));
        const localPaymentIds = new Set();
        const plannedUpdates = [];

        for (const item of unpaid) {
            if (remainingToAllocate <= 0) break;
            const payAmt = round2(Math.min(remainingToAllocate, item.currentDue));
            if (payAmt <= 0) continue;

            const newPaidAmount = round2(item.existingPaid + payAmt);
            const newDueAmount = round2(Math.max(0, item.currentDue - payAmt));
            const newPaymentStatus = newDueAmount === 0 ? "paid" : (newPaidAmount > 0 ? "partial" : "due");
            const paymentId = await generateSalePaymentId(salesCollection, localPaymentIds);

            const paymentEntry = {
                paymentId,
                type: "due_collection",
                method: paymentMethod,
                amount: payAmt,
                date: now,
                note,
                remainingDue: newDueAmount
            };

            const setPayload = {
                paidAmount: newPaidAmount,
                dueAmount: newDueAmount,
                paymentStatus: newPaymentStatus,
                updatedAt: now
            };

            if (item.sale.isExchange) {
                setPayload.cashPaid = round2((Number(item.sale.cashPaid) || 0) + payAmt);
                if (!item.sale.paymentMethod || item.sale.paymentMethod === "Exchange") {
                    setPayload.paymentMethod = `Split (Exchange + ${paymentMethod})`;
                }
            }

            const updateOp = Array.isArray(item.sale.payments)
                ? { $set: setPayload, $push: { payments: paymentEntry } }
                : { $set: { ...setPayload, payments: [paymentEntry] } };

            plannedUpdates.push({
                saleId: item.sale._id,
                invoiceNo: item.sale.invoiceNo || '',
                filter: { _id: item.sale._id, dueAmount: { $gte: payAmt - 0.005 } },
                updateOp,
                paymentEntry,
                paidApplied: payAmt,
                dueBefore: item.currentDue,
                remainingDue: newDueAmount
            });

            remainingToAllocate = round2(Math.max(0, remainingToAllocate - payAmt));
        }

        const updatedSales = [];
        const session = getClient().startSession();
        try {
            await session.withTransaction(async () => {
                for (const plan of plannedUpdates) {
                    const updatedResult = await salesCollection.findOneAndUpdate(
                        plan.filter,
                        plan.updateOp,
                        { returnDocument: "after", session }
                    );
                    const updatedDoc = updatedResult && (updatedResult._id ? updatedResult : updatedResult.value);
                    if (!updatedDoc) {
                        const conflictErr = new Error("Due balance changed concurrently. Please refresh and try again.");
                        conflictErr.statusCode = 409;
                        throw conflictErr;
                    }
                    updatedSales.push(updatedDoc);
                }
            });
        } finally {
            await session.endSession();
        }

        const totalCollected = round2(plannedUpdates.reduce((s, p) => s + p.paidApplied, 0));
        const remainingRetailerDue = round2(Math.max(0, totalRetailerDue - totalCollected));

        res.send({
            success: true,
            message: remainingRetailerDue === 0
                ? "Retailer due collected in full"
                : `Collected ${totalCollected} across ${plannedUpdates.length} invoice(s)`,
            totalCollected,
            remainingRetailerDue,
            paymentMethod,
            allocations: plannedUpdates.map((p) => ({
                saleId: p.saleId,
                invoiceNo: p.invoiceNo,
                paymentId: p.paymentEntry.paymentId,
                amountPaid: p.paidApplied,
                dueBefore: p.dueBefore,
                dueAfter: p.remainingDue
            })),
            updatedSales
        });
    } catch (err) {
        if (err.statusCode === 409) {
            return res.status(409).send({ success: false, message: err.message });
        }
        console.error("Error collecting retailer due:", err);
        res.status(500).send({ success: false, message: "Failed to collect retailer due payment" });
    }
};

module.exports = {
    getRetailerNames,
    ensureRetailer,
    createRetailer,
    getRetailers,
    getRetailerDetails,
    updateRetailer,
    deleteRetailer,
    collectRetailerDue
};
