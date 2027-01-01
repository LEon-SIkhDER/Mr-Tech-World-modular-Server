const { ObjectId } = require('mongodb');
const { getClient, getCollections } = require('../../config/db');
const { generatePaymentId, generateVoucherNo } = require('../../utils/idGenerators');
const { resolveDhakaBusinessDate } = require('../../utils/dateRange');
const { normalizePaidBy } = require('../supplierPayments/supplierPayments.controller');

const roundMoney = (v) => Math.round((Number(v) || 0) * 100) / 100;

const normalizeSupplierName = (raw) => String(raw || '').trim().replace(/\s+/g, ' ');
const escapeRegex = (str) => String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const buildExactNameRegex = (cleanName) =>
    new RegExp(`^\\s*${cleanName.split(' ').map(escapeRegex).join('\\s+')}\\s*$`, 'i');

const ALLOWED_SUPPLIER_PAYMENT_METHODS = [
    "Cash",
    "Bank Transfer",
    "bKash",
    "Nagad",
    "Rocket",
    "Cheque",
    "Card",
    "Others"
];

const buildSupplierPurchaseOr = (id, supObjId, supName) => {
    const escapedName = supName ? supName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : "";
    const exactNameRegex = escapedName ? new RegExp(`^${escapedName}$`, "i") : null;
    const purchaseOr = [
        { supplierId: id },
        { supplierId: supObjId },
        { "supplier.supplierId": id },
        { "supplier.supplierId": supObjId }
    ];
    if (exactNameRegex) {
        purchaseOr.push(
            { supplierName: exactNameRegex },
            { supplier: exactNameRegex },
            { "supplier.name": exactNameRegex }
        );
    }
    return purchaseOr;
};

const computePurchaseDueState = (purchase) => {
    const existingPaid = roundMoney(Math.max(0, Number(purchase.paidAmount) || 0));
    const totalCost = roundMoney(Math.max(0, Number(purchase.totalCost) || 0));
    const existingRefund = roundMoney(Math.max(0, Number(purchase.refundAmount) || 0));
    const existingCashRefunded = roundMoney(Math.max(0, Number(purchase.cashRefunded) || 0));
    const computedDue = roundMoney(
        Math.max(0, Math.max(0, totalCost - existingRefund) - Math.max(0, existingPaid - existingCashRefunded))
    );
    const hasExplicitDue = purchase.dueAmount !== undefined && purchase.dueAmount !== null;
    const currentDue = hasExplicitDue
        ? roundMoney(Math.max(0, Number(purchase.dueAmount) || 0))
        : computedDue;
    return { existingPaid, hasExplicitDue, currentDue };
};

const getSuppliers = async (req, res) => {
    const { supplierCollection } = getCollections();

    try {
        const { search, q } = req.query;
        const searchQuery = (search || q || "").trim();

        const pipeline = [];

        if (searchQuery) {
            const regex = new RegExp(searchQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
            pipeline.push({
                $match: {
                    $or: [
                        { name: regex },
                        { contactPerson: regex },
                        { phone: regex },
                        { email: regex },
                        { address: regex }
                    ]
                }
            });
        }

        pipeline.push(
            {
                $lookup: {
                    from: "products",
                    let: { supIdStr: { $toString: "$_id" }, supId: "$_id", supName: "$name" },
                    pipeline: [
                        {
                            $match: {
                                $expr: {
                                    $gt: [
                                        {
                                            $size: {
                                                $filter: {
                                                    input: {
                                                        $reduce: {
                                                            input: { $ifNull: ["$variants", []] },
                                                            initialValue: [],
                                                            in: { $concatArrays: ["$$value", { $ifNull: ["$$this.batches", []] }] }
                                                        }
                                                    },
                                                    as: "b",
                                                    cond: {
                                                        $or: [
                                                            { $eq: ["$$b.supplierId", "$$supIdStr"] },
                                                            { $eq: ["$$b.supplierId", "$$supId"] },
                                                            { $and: [{ $ne: ["$$supName", null] }, { $ne: ["$$supName", ""] }, { $eq: ["$$b.supplier", "$$supName"] }] },
                                                            { $and: [{ $ne: ["$$supName", null] }, { $ne: ["$$supName", ""] }, { $eq: ["$$b.supplierName", "$$supName"] }] }
                                                        ]
                                                    }
                                                }
                                            }
                                        },
                                        0
                                    ]
                                }
                            }
                        },
                        {
                            $project: {
                                _id: 1,
                                stockFromSupplier: {
                                    $reduce: {
                                        input: {
                                            $reduce: {
                                                input: { $ifNull: ["$variants", []] },
                                                initialValue: [],
                                                in: { $concatArrays: ["$$value", { $ifNull: ["$$this.batches", []] }] }
                                            }
                                        },
                                        initialValue: 0,
                                        in: {
                                            $cond: [
                                                {
                                                    $or: [
                                                        { $eq: ["$$this.supplierId", "$$supIdStr"] },
                                                        { $eq: ["$$this.supplierId", "$$supId"] },
                                                        { $and: [{ $ne: ["$$supName", null] }, { $ne: ["$$supName", ""] }, { $eq: ["$$this.supplier", "$$supName"] }] },
                                                        { $and: [{ $ne: ["$$supName", null] }, { $ne: ["$$supName", ""] }, { $eq: ["$$this.supplierName", "$$supName"] }] }
                                                    ]
                                                },
                                                { $add: ["$$value", { $toDouble: { $ifNull: ["$$this.remainingQuantity", 0] } }] },
                                                "$$value"
                                            ]
                                        }
                                    }
                                }
                            }
                        },
                        {
                            $group: {
                                _id: null,
                                productIds: { $addToSet: { $toString: "$_id" } },
                                totalStock: { $sum: "$stockFromSupplier" }
                            }
                        }
                    ],
                    as: "productStats"
                }
            },
            {
                $lookup: {
                    from: "purchases",
                    let: { supIdStr: { $toString: "$_id" }, supId: "$_id", supName: "$name" },
                    pipeline: [
                        {
                            $match: {
                                $expr: {
                                    $or: [
                                        { $eq: ["$supplierId", "$$supIdStr"] },
                                        { $eq: ["$supplierId", "$$supId"] },
                                        { $and: [{ $ne: ["$$supName", null] }, { $ne: ["$$supName", ""] }, { $eq: ["$supplier", "$$supName"] }] },
                                        { $and: [{ $ne: ["$$supName", null] }, { $ne: ["$$supName", ""] }, { $eq: ["$supplierName", "$$supName"] }] }
                                    ]
                                }
                            }
                        },
                        {
                            $group: {
                                _id: null,
                                purchasesCount: { $sum: 1 },
                                distinctProducts: { $addToSet: { $toString: "$productId" } },
                                totalDue: {
                                    $sum: {
                                        $cond: [
                                            {
                                                $or: [
                                                    { $eq: ["$isExchange", true] },
                                                    { $eq: ["$purchaseType", "exchange"] }
                                                ]
                                            },
                                            0,
                                            {
                                                $max: [
                                                    0,
                                                    {
                                                        $toDouble: {
                                                            $ifNull: [
                                                                "$dueAmount",
                                                                {
                                                                    $subtract: [
                                                                        { $toDouble: { $ifNull: ["$totalCost", 0] } },
                                                                        { $toDouble: { $ifNull: ["$paidAmount", { $ifNull: ["$totalCost", 0] }] } }
                                                                    ]
                                                                }
                                                            ]
                                                        }
                                                    }
                                                ]
                                            }
                                        ]
                                    }
                                }
                            }
                        }
                    ],
                    as: "purchaseStats"
                }
            },
            {
                $lookup: {
                    from: "returns",
                    let: { supIdStr: { $toString: "$_id" }, supId: "$_id", supName: "$name" },
                    pipeline: [
                        {
                            $match: {
                                status: { $in: ["pending_supplier_return", "sent_to_supplier"] },
                                $expr: {
                                    $or: [
                                        { $eq: ["$supplierIdStr", "$$supIdStr"] },
                                        { $eq: ["$supplierId", "$$supId"] },
                                        {
                                            $and: [
                                                { $ne: ["$$supName", null] },
                                                { $ne: ["$$supName", ""] },
                                                { $eq: ["$supplierName", "$$supName"] }
                                            ]
                                        }
                                    ]
                                }
                            }
                        },
                        {
                            $group: {
                                _id: null,
                                pendingInShopUnits: {
                                    $sum: {
                                        $cond: [
                                            { $eq: ["$status", "pending_supplier_return"] },
                                            { $ifNull: ["$pendingQuantity", "$quantity"] },
                                            0
                                        ]
                                    }
                                },
                                sentToSupplierUnits: {
                                    $sum: {
                                        $cond: [
                                            { $eq: ["$status", "sent_to_supplier"] },
                                            { $ifNull: ["$pendingQuantity", "$quantity"] },
                                            0
                                        ]
                                    }
                                },
                                pendingReturnUnits: { $sum: { $ifNull: ["$pendingQuantity", "$quantity"] } },
                                pendingReturnValue: {
                                    $sum: {
                                        $multiply: [
                                            { $ifNull: ["$unitPurchasePrice", "$unitCostPrice", 0] },
                                            { $ifNull: ["$pendingQuantity", "$quantity"] }
                                        ]
                                    }
                                }
                            }
                        }
                    ],
                    as: "returnStats"
                }
            },
            {
                $addFields: {
                    pStats: { $arrayElemAt: ["$productStats", 0] },
                    purStats: { $arrayElemAt: ["$purchaseStats", 0] },
                    retStats: { $arrayElemAt: ["$returnStats", 0] }
                }
            },
            {
                $addFields: {
                    uniqueProducts: {
                        $setUnion: [
                            { $ifNull: ["$pStats.productIds", []] },
                            {
                                $filter: {
                                    input: { $ifNull: ["$purStats.distinctProducts", []] },
                                    as: "pid",
                                    cond: { $and: [{ $ne: ["$$pid", null] }, { $ne: ["$$pid", ""] }] }
                                }
                            }
                        ]
                    }
                }
            },
            {
                $addFields: {
                    productsCount: { $size: "$uniqueProducts" },
                    totalProducts: { $size: "$uniqueProducts" },
                    totalStock: { $ifNull: ["$pStats.totalStock", 0] },
                    purchasesCount: { $ifNull: ["$purStats.purchasesCount", 0] },
                    totalDue: { $round: [{ $ifNull: ["$purStats.totalDue", 0] }, 2] },
                    pendingInShopUnits: { $ifNull: ["$retStats.pendingInShopUnits", 0] },
                    sentToSupplierUnits: { $ifNull: ["$retStats.sentToSupplierUnits", 0] },
                    pendingReturnUnits: { $ifNull: ["$retStats.pendingReturnUnits", 0] },
                    pendingReturnValue: { $ifNull: ["$retStats.pendingReturnValue", 0] }
                }
            },
            {
                $project: {
                    productStats: 0,
                    purchaseStats: 0,
                    returnStats: 0,
                    pStats: 0,
                    purStats: 0,
                    retStats: 0,
                    uniqueProducts: 0
                }
            },
            {
                $sort: { createdAt: -1, _id: -1 }
            }
        );

        const result = await supplierCollection.aggregate(pipeline).toArray();
        res.send(result);
    } catch (err) {
        console.error("Error fetching suppliers:", err);
        res.status(500).send({ message: "Failed to fetch suppliers" });
    }
};

const getSupplierNames = async (req, res) => {
    const { supplierCollection } = getCollections();

    try {
        const { search, q } = req.query;
        const searchQuery = (search || q || "").trim();
        const query = {};
        if (searchQuery) {
            const regex = new RegExp(searchQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
            query.$or = [{ name: regex }, { contactPerson: regex }, { phone: regex }];
        }
        const projection = { projection: { name: 1 } };
        const result = await supplierCollection.find(query, projection).toArray();
        res.send(result);
    } catch (err) {
        console.error("Error fetching supplier names:", err);
        res.status(500).send({ message: "Failed to fetch supplier names" });
    }
};

const createSupplier = async (req, res) => {
    const { supplierCollection } = getCollections();

    try {
        const body = req.body || {};
        const cleanName = normalizeSupplierName(body.name);
        if (!cleanName) {
            return res.status(400).send({ message: "Supplier name is required" });
        }
        const trimmedPhone = String(body.phone || "").trim();
        if (!trimmedPhone) {
            return res.status(400).send({ message: "Phone number is required" });
        }

        const nameLower = cleanName.toLowerCase();
        const exactNameRegex = buildExactNameRegex(cleanName);
        const existing = await supplierCollection.findOne({
            $or: [{ nameLower }, { name: exactNameRegex }]
        });
        if (existing) {
            return res.status(409).send({
                success: false,
                message: `Supplier "${existing.name}" already exists`
            });
        }

        const now = new Date();
        const data = {
            ...body,
            name: cleanName,
            nameLower,
            phone: trimmedPhone,
            contactPerson: String(body.contactPerson || "").trim(),
            address: String(body.address || "").trim(),
            email: String(body.email || "").trim(),
            notes: String(body.notes || "").trim(),
            createdAt: now,
            updatedAt: now
        };
        const result = await supplierCollection.insertOne(data);
        res.send(result);
    } catch (err) {
        if (err?.code === 11000) {
            return res.status(409).send({
                success: false,
                message: "A supplier with this name already exists"
            });
        }
        console.error("Error creating supplier:", err);
        res.status(500).send({ message: "Failed to create supplier" });
    }
};

const updateSupplier = async (req, res) => {
    const { purchaseCollection, supplierCollection, supplierPaymentCollection } = getCollections();

    try {
        const { id } = req.params;
        if (!ObjectId.isValid(id)) {
            return res.status(400).send({ message: "Invalid supplier ID format" });
        }
        const data = req.body || {};
        const trimmedName = normalizeSupplierName(data.name);
        if (!trimmedName) {
            return res.status(400).send({ message: "Supplier name is required" });
        }
        if (!data.phone || !String(data.phone).trim()) {
            return res.status(400).send({ message: "Phone number is required" });
        }

        const objId = new ObjectId(id);
        const existingSupplier = await supplierCollection.findOne({ _id: objId });
        if (!existingSupplier) {
            return res.status(404).send({ message: "Supplier not found" });
        }

        const nextNameLower = trimmedName.toLowerCase();
        const exactNameRegex = buildExactNameRegex(trimmedName);
        const conflict = await supplierCollection.findOne({
            _id: { $ne: objId },
            $or: [{ nameLower: nextNameLower }, { name: exactNameRegex }]
        });
        if (conflict) {
            return res.status(409).send({
                success: false,
                message: `Another supplier named "${conflict.name}" already exists`
            });
        }

        const query = { _id: objId };
        const updateDoc = {
            $set: {
                name: trimmedName,
                nameLower: nextNameLower,
                phone: String(data.phone).trim(),
                contactPerson: (data.contactPerson || "").trim(),
                address: (data.address || "").trim(),
                email: (data.email || "").trim(),
                notes: (data.notes || "").trim(),
                updatedAt: new Date()
            }
        };
        const result = await supplierCollection.updateOne(query, updateDoc);

        // * if supplier name changed, sync purchase records referencing this supplier!!!!!!!!!!!!!!!!!!!!!!!
        if (existingSupplier.name && existingSupplier.name !== trimmedName) {
            await Promise.all([
                purchaseCollection.updateMany(
                    { $or: [{ supplierId: id }, { supplierId: objId }, { supplier: existingSupplier.name }] },
                    { $set: { supplier: trimmedName, supplierName: trimmedName } }
                ).catch(err => console.error("Error syncing purchase supplier references:", err)),
                supplierPaymentCollection.updateMany(
                    { $or: [{ supplierId: id }, { supplierId: objId }, { supplierName: existingSupplier.name }] },
                    { $set: { supplierName: trimmedName } }
                ).catch(err => console.error("Error syncing supplier payment references:", err))
            ]);
        }

        res.send(result);
    } catch (err) {
        if (err?.code === 11000) {
            return res.status(409).send({
                success: false,
                message: "A supplier with this name already exists"
            });
        }
        console.error("Error updating supplier:", err);
        res.status(500).send({ message: "Failed to update supplier" });
    }
};

const deleteSupplier = async (req, res) => {
    const { productCollection, purchaseCollection, supplierCollection } = getCollections();

    try {
        const { id } = req.params;
        if (!ObjectId.isValid(id)) {
            return res.status(400).send({ message: "Invalid supplier ID format" });
        }

        // 1. Verify supplier exists
        const supplier = await supplierCollection.findOne({ _id: new ObjectId(id) });
        if (!supplier) {
            return res.status(404).send({ message: "Supplier not found" });
        }

        // 2. Check if products in inventory were brought from this supplier (via batches)
        const supplierBatchMatches = [
            { "variants.batches.supplierId": id },
            { "variants.batches.supplierId": new ObjectId(id) }
        ];
        if (supplier.name) {
            supplierBatchMatches.push({ "variants.batches.supplier": supplier.name });
        }

        // 3. Check if any purchase records exist for this supplier
        const purchaseMatches = [
            { supplierId: id },
            { supplierId: new ObjectId(id) }
        ];
        if (supplier.name) {
            purchaseMatches.push({ supplier: supplier.name });
            purchaseMatches.push({ supplierName: supplier.name });
        }

        const [assignedProductsCount, purchasesCount] = await Promise.all([
            productCollection.countDocuments({ $or: supplierBatchMatches }),
            purchaseCollection.countDocuments({ $or: purchaseMatches })
        ]);

        if (assignedProductsCount > 0 || purchasesCount > 0) {
            const reasons = [];
            if (assignedProductsCount > 0) {
                reasons.push(`${assignedProductsCount} product(s) in catalog`);
            }
            if (purchasesCount > 0) {
                reasons.push(`${purchasesCount} purchase invoice(s)`);
            }
            return res.status(400).send({
                message: `Cannot delete supplier: ${reasons.join(" and ")} were brought from "${supplier.name}". Please reassign or delete these records first.`
            });
        }

        // 4. Safe to delete
        const result = await supplierCollection.deleteOne({ _id: new ObjectId(id) });
        res.send(result);
    } catch (err) {
        console.error("Error deleting supplier:", err);
        res.status(500).send({ message: "Failed to delete supplier" });
    }
};

const getSupplierDetails = async (req, res) => {
    const {
        supplierCollection,
        productCollection,
        purchaseCollection,
        returnCollection,
        supplierPaymentCollection
    } = getCollections();

    try {
        const { id } = req.params;
        if (!ObjectId.isValid(id)) {
            return res.status(400).send({ message: "Invalid supplier ID format" });
        }

        const supObjId = new ObjectId(id);
        const supplier = await supplierCollection.findOne({ _id: supObjId });
        if (!supplier) {
            return res.status(404).send({ message: "Supplier not found" });
        }

        const supName = (supplier.name || "").trim();
        const escapedName = supName ? supName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : "";
        const exactNameRegex = escapedName ? new RegExp(`^${escapedName}$`, "i") : null;

        const purchaseOr = [
            { supplierId: id },
            { supplierId: supObjId },
            { "supplier.supplierId": id },
            { "supplier.supplierId": supObjId }
        ];
        if (exactNameRegex) {
            purchaseOr.push(
                { supplierName: exactNameRegex },
                { supplier: exactNameRegex },
                { "supplier.name": exactNameRegex }
            );
        }

        const productOr = [
            { "variants.batches.supplierId": id },
            { "variants.batches.supplierId": supObjId }
        ];
        if (exactNameRegex) {
            productOr.push(
                { "variants.batches.supplierName": exactNameRegex },
                { "variants.batches.supplier": exactNameRegex },
                { supplierName: exactNameRegex },
                { supplier: exactNameRegex }
            );
        }

        const returnOr = [
            { supplierIdStr: id },
            { supplierId: supObjId }
        ];
        if (exactNameRegex) {
            returnOr.push({ supplierName: exactNameRegex });
        }

        const supplierPaymentOr = [
            { supplierId: id },
            { supplierId: supObjId }
        ];
        if (exactNameRegex) {
            supplierPaymentOr.push({ supplierName: exactNameRegex });
        }

        const [purchases, directProducts, supplierReturns, storedVouchers] = await Promise.all([
            purchaseCollection.find({ $or: purchaseOr }).sort({ createdAt: -1 }).toArray(),
            productCollection.find({ $or: productOr, status: { $ne: "deleted" } }).sort({ createdAt: -1 }).toArray(),
            returnCollection.find({ $or: returnOr }).sort({ createdAt: -1 }).toArray(),
            supplierPaymentCollection.find({ $or: supplierPaymentOr }).sort({ paymentDate: -1, createdAt: -1 }).toArray()
        ]);

        // Also fetch any products referenced by purchases that were not already in directProducts
        const directProdIds = new Set(directProducts.map((p) => p._id.toString()));
        const extraProdIdObjs = [
            ...new Set(
                purchases
                    .map((pur) => pur.productId)
                    .filter((pid) => pid && ObjectId.isValid(pid) && !directProdIds.has(String(pid)))
                    .map((pid) => String(pid))
            )
        ].map((pid) => new ObjectId(pid));

        const extraProducts = extraProdIdObjs.length > 0
            ? await productCollection.find({ _id: { $in: extraProdIdObjs }, status: { $ne: "deleted" } }).toArray()
            : [];

        const allProductsRaw = [...directProducts, ...extraProducts];
        const productThumbMap = new Map();

        // Group pending (in shop), sent (with supplier), and settled returns by productIdStr
        const pendingReturns = [];
        const sentReturns = [];
        const returnHistory = [];
        const returnsByProd = new Map();

        for (const ret of supplierReturns) {
            const pKey = ret.productIdStr || (ret.productId ? ret.productId.toString() : "");
            if (!returnsByProd.has(pKey)) {
                returnsByProd.set(pKey, {
                    pendingQty: 0,
                    sentQty: 0,
                    damagedLossQty: 0,
                    settledQty: 0,
                    pendingRecords: [],
                    sentRecords: []
                });
            }
            const bucket = returnsByProd.get(pKey);
            const pQty = Math.max(1, Number(ret.pendingQuantity ?? ret.quantity) || 1);
            if (ret.status === "pending_supplier_return") {
                bucket.pendingQty += pQty;
                bucket.pendingRecords.push(ret);
                pendingReturns.push(ret);
            } else if (ret.status === "sent_to_supplier") {
                bucket.sentQty += pQty;
                bucket.sentRecords.push(ret);
                sentReturns.push(ret);
            } else {
                if (ret.status === "damaged_loss") {
                    bucket.damagedLossQty += Math.max(1, Number(ret.quantity) || 1);
                } else if (ret.status === "settled_with_supplier") {
                    bucket.settledQty += Math.max(1, Number(ret.quantity) || 1);
                }
                returnHistory.push(ret);
            }
        }

        const matchesSupplierBatch = (b) => {
            if (!b) return false;
            const bSupId = b.supplierId ? String(b.supplierId) : "";
            if (bSupId === id) return true;
            const bName = String(b.supplierName || b.supplier || "").trim().toLowerCase();
            return Boolean(supName && bName && bName === supName.toLowerCase());
        };

        let liveStockFromSupplier = 0;
        const enrichedProducts = allProductsRaw.map((prod) => {
            let img = "";
            if (typeof prod.image === "string" && prod.image) img = prod.image;
            else if (Array.isArray(prod.images) && prod.images.length > 0) {
                const f = prod.images[0];
                img = typeof f === "object" && f !== null ? (f.url || "") : String(f || "");
            }
            productThumbMap.set(prod._id.toString(), img);

            const variants = Array.isArray(prod.variants) ? prod.variants : [];
            let totalCatalogStock = 0;
            let supplierStock = 0;
            let totalPurchasedFromSupplier = 0;
            const retailPrices = [];
            const mrps = [];

            const cleanVariants = variants.map((v) => {
                const vQty = Math.max(0, Number(v.quantity) || 0);
                totalCatalogStock += vQty;
                if (Number(v.retailPrice) > 0) retailPrices.push(Number(v.retailPrice));
                if (Number(v.mrp) > 0) mrps.push(Number(v.mrp));

                let vSupRem = 0;
                let vSupRec = 0;
                let latestCost = 0;
                for (const b of (Array.isArray(v.batches) ? v.batches : [])) {
                    if (matchesSupplierBatch(b)) {
                        vSupRem += Math.max(0, Number(b.remainingQuantity) || 0);
                        vSupRec += Math.max(0, Number(b.receivedQuantity) || 0);
                        if (Number(b.purchasePrice) > 0) latestCost = Number(b.purchasePrice);
                    }
                }
                supplierStock += vSupRem;
                totalPurchasedFromSupplier += vSupRec;

                return {
                    variantId: v.variantId || "",
                    title: v.title || "Standard",
                    barcode: v.barcode || "",
                    quantity: vQty,
                    supplierRemainingQty: vSupRem,
                    supplierReceivedQty: vSupRec,
                    latestPurchasePrice: latestCost,
                    retailPrice: Number(v.retailPrice) || 0,
                    mrp: Number(v.mrp) || 0
                };
            });

            liveStockFromSupplier += supplierStock;
            const retInfo = returnsByProd.get(prod._id.toString()) || {
                pendingQty: 0,
                sentQty: 0,
                damagedLossQty: 0,
                settledQty: 0,
                pendingRecords: [],
                sentRecords: []
            };

            return {
                _id: prod._id,
                name: prod.name || "Unnamed Product",
                brand: prod.brand || "",
                model: prod.model || "",
                productType: prod.productType || "simple",
                hasImei: Boolean(prod.hasImei),
                status: prod.status || "active",
                image: img,
                totalStock: totalCatalogStock,
                supplierStock,
                totalPurchasedFromSupplier,
                minRetailPrice: retailPrices.length > 0 ? Math.min(...retailPrices) : 0,
                maxRetailPrice: retailPrices.length > 0 ? Math.max(...retailPrices) : 0,
                minMrp: mrps.length > 0 ? Math.min(...mrps) : 0,
                maxMrp: mrps.length > 0 ? Math.max(...mrps) : 0,
                pendingSupplierReturnQty: retInfo.pendingQty,
                sentToSupplierQty: retInfo.sentQty,
                damagedLossQty: retInfo.damagedLossQty,
                settledSupplierQty: retInfo.settledQty,
                pendingSupplierReturns: retInfo.pendingRecords,
                sentSupplierReturns: retInfo.sentRecords,
                variants: cleanVariants
            };
        });

        let totalInvestment = 0;
        let totalPaid = 0;
        let totalDue = 0;
        let totalPurchasedUnits = 0;

        const enrichedPurchases = purchases.map((pur) => {
            const pVariants = Array.isArray(pur.variants) ? pur.variants : [];
            const qty = Number(pur.totalQuantity) || pVariants.reduce((s, v) => s + (Number(v.quantity) || 0), 0);
            const sub = Number(pur.subtotal) || pVariants.reduce((s, v) => s + ((Number(v.quantity) || 0) * (Number(v.purchasePrice) || 0)), 0);
            const ship = Number(pur.shippingCost) || 0;
            const extra = Number(pur.extraCost) || 0;
            const cost = pur.totalCost !== undefined ? Number(pur.totalCost) : (sub + ship + extra);
            const paid = pur.paidAmount !== undefined ? Number(pur.paidAmount) : cost;
            const refund = Number(pur.refundAmount) || 0;
            const cashRefunded = Number(pur.cashRefunded) || 0;
            const computedDue = Math.max(0, Math.max(0, cost - refund) - Math.max(0, paid - cashRefunded));
            const due = Math.max(0, pur.dueAmount !== undefined && pur.dueAmount !== null ? Number(pur.dueAmount) : computedDue);
            const isEx = pur.isExchange === true || pur.purchaseType === "exchange";

            totalInvestment += cost;
            totalPaid += paid;
            if (!isEx) {
                totalDue += due;
            }
            totalPurchasedUnits += qty;

            const pidStr = pur.productId ? String(pur.productId) : "";
            return {
                ...pur,
                totalQuantity: qty,
                subtotal: sub,
                totalCost: cost,
                paidAmount: paid,
                dueAmount: due,
                productThumbnail: pidStr ? (productThumbMap.get(pidStr) || "") : ""
            };
        });

        const coveredVoucherNos = new Set();
        const coveredPaymentIds = new Set();
        for (const v of storedVouchers) {
            if (v?.voucherNo) coveredVoucherNos.add(String(v.voucherNo));
            for (const alloc of (Array.isArray(v?.allocations) ? v.allocations : [])) {
                if (alloc?.paymentId) coveredPaymentIds.add(String(alloc.paymentId));
            }
        }

        const legacyEntries = [];
        for (const pur of enrichedPurchases) {
            if (pur.isExchange === true || pur.purchaseType === "exchange") continue;
            const pList = Array.isArray(pur.payments) ? pur.payments : [];
            for (const pay of pList) {
                if (!pay || (Number(pay.amount) || 0) <= 0) continue;
                const vNo = pay.voucherNo ? String(pay.voucherNo) : '';
                const pId = pay.paymentId ? String(pay.paymentId) : '';
                if ((vNo && coveredVoucherNos.has(vNo)) || (pId && coveredPaymentIds.has(pId))) {
                    continue;
                }
                legacyEntries.push({
                    _id: `legacy-${pur._id}-${pId || legacyEntries.length}`,
                    isLegacy: true,
                    voucherNo: vNo || pId || `PAY-${legacyEntries.length + 1}`,
                    type: pay.type === "supplier_due_payment" ? "due_payment_single" : "initial_purchase_payment",
                    supplierId: pur.supplierId || supObjId,
                    supplierName: supplier.name || pur.supplierName || "",
                    supplierPhone: supplier.phone || "",
                    totalAmount: roundMoney(Number(pay.amount) || 0),
                    paymentMethod: pay.method || "Cash",
                    paymentDate: pay.date || pur.purchaseDate || pur.createdAt,
                    note: pay.note || "",
                    paidBy: { id: null, name: pay.paidBy || "Legacy", email: "" },
                    allocations: [
                        {
                            purchaseId: pur._id,
                            invoiceNo: pur.invoiceNo || "",
                            productName: pur.productName || "",
                            paymentId: pId,
                            amountPaid: roundMoney(Number(pay.amount) || 0),
                            dueAfter: pay.remainingDue !== undefined && pay.remainingDue !== null ? roundMoney(Number(pay.remainingDue)) : null
                        }
                    ],
                    createdAt: pay.date || pur.createdAt
                });
            }
        }

        const paymentHistory = [...storedVouchers, ...legacyEntries].sort(
            (a, b) => new Date(b.paymentDate || b.createdAt || 0) - new Date(a.paymentDate || a.createdAt || 0)
        );

        const activeSupplierReturns = [...pendingReturns, ...sentReturns];
        const pendingInShopUnits = pendingReturns.reduce(
            (sum, r) => sum + Math.max(1, Number(r.pendingQuantity ?? r.quantity) || 1),
            0
        );
        const sentToSupplierUnits = sentReturns.reduce(
            (sum, r) => sum + Math.max(1, Number(r.pendingQuantity ?? r.quantity) || 1),
            0
        );
        const pendingReturnUnits = pendingInShopUnits + sentToSupplierUnits;
        const pendingReturnValue = activeSupplierReturns.reduce(
            (sum, r) =>
                sum +
                Math.round(
                    (Number(r.unitPurchasePrice || r.unitCostPrice) || 0) *
                        Math.max(1, Number(r.pendingQuantity ?? r.quantity) || 1)
                ),
            0
        );
        const totalSendingCost = sentReturns.reduce(
            (sum, r) => sum + Math.round(Math.max(0, Number(r.remainingSendingCost ?? r.sendingCost) || 0)),
            0
        );
        const settledReturnUnits = returnHistory
            .filter((r) => r.status === "settled_with_supplier")
            .reduce((sum, r) => sum + Math.max(1, Number(r.quantity) || 1), 0);

        res.send({
            success: true,
            supplier,
            stats: {
                totalProducts: enrichedProducts.length,
                liveStockFromSupplier,
                totalPurchases: enrichedPurchases.length,
                totalPurchasedUnits,
                totalInvestment: Math.round(totalInvestment * 100) / 100,
                totalPaid: Math.round(totalPaid * 100) / 100,
                totalDue: Math.round(totalDue * 100) / 100,
                pendingInShopUnits,
                sentToSupplierUnits,
                pendingReturnUnits,
                pendingReturnValue,
                totalSendingCost,
                settledReturnUnits
            },
            pendingReturns,
            sentReturns,
            activeSupplierReturns,
            returnHistory,
            paymentHistory,
            products: enrichedProducts,
            purchases: enrichedPurchases
        });
    } catch (err) {
        console.error("Error fetching supplier details:", err);
        res.status(500).send({ message: "Failed to fetch supplier details" });
    }
};

const paySupplierDue = async (req, res) => {
    const { supplierCollection, purchaseCollection, supplierPaymentCollection } = getCollections();

    try {
        const id = String(req.params.id || '').trim();
        if (!ObjectId.isValid(id)) {
            return res.status(400).send({ success: false, message: "Invalid supplier ID format" });
        }

        const supObjId = new ObjectId(id);
        const supplier = await supplierCollection.findOne({ _id: supObjId });
        if (!supplier) {
            return res.status(404).send({ success: false, message: "Supplier not found" });
        }

        const rawAmount = req.body?.amount;
        const parsedAmount = Number(rawAmount);
        if (rawAmount === undefined || rawAmount === null || rawAmount === '' || !Number.isFinite(parsedAmount)) {
            return res.status(400).send({ success: false, message: "A valid payment amount is required" });
        }

        const amount = roundMoney(parsedAmount);
        if (amount <= 0) {
            return res.status(400).send({ success: false, message: "Payment amount must be greater than 0" });
        }

        const requestedMethod = String(req.body?.paymentMethod || '').trim();
        let paymentMethod = "Cash";
        if (requestedMethod) {
            const matchedMethod = ALLOWED_SUPPLIER_PAYMENT_METHODS.find(
                (m) => m.toLowerCase() === requestedMethod.toLowerCase()
            );
            if (!matchedMethod) {
                return res.status(400).send({
                    success: false,
                    message: `Invalid payment method "${requestedMethod}". Allowed: ${ALLOWED_SUPPLIER_PAYMENT_METHODS.join(", ")}`
                });
            }
            paymentMethod = matchedMethod;
        }

        const note = String(req.body?.note || '').trim().slice(0, 300) || "Supplier due payment";
        const paidBy = normalizePaidBy(req.body?.paidBy);
        const now = new Date();
        const paymentDateObj = req.body?.paymentDate
            ? resolveDhakaBusinessDate(req.body.paymentDate, now)
            : now;

        const supName = (supplier.name || "").trim();
        const purchaseOr = buildSupplierPurchaseOr(id, supObjId, supName);

        const candidatePurchases = await purchaseCollection
            .find({
                $and: [
                    { $or: purchaseOr },
                    { isExchange: { $ne: true } },
                    { purchaseType: { $ne: "exchange" } }
                ]
            })
            .sort({ purchaseDate: 1, createdAt: 1, _id: 1 })
            .toArray();

        const unpaid = [];
        for (const pur of candidatePurchases) {
            const dueState = computePurchaseDueState(pur);
            if (dueState.currentDue > 0) {
                unpaid.push({ pur, ...dueState });
            }
        }

        const totalSupplierDue = roundMoney(unpaid.reduce((s, item) => s + item.currentDue, 0));
        if (totalSupplierDue <= 0) {
            return res.status(400).send({ success: false, message: "This supplier has no remaining due balance" });
        }

        if (amount > totalSupplierDue) {
            return res.status(400).send({
                success: false,
                message: `Payment amount cannot exceed supplier's total remaining due (${totalSupplierDue})`
            });
        }

        let remainingToAllocate = amount;
        const localPaymentIds = new Set();
        const plannedUpdates = [];
        const voucherNo = await generateVoucherNo();

        for (const item of unpaid) {
            if (remainingToAllocate <= 0) break;
            const payAmt = roundMoney(Math.min(remainingToAllocate, item.currentDue));
            if (payAmt <= 0) continue;

            const newPaidAmount = roundMoney(item.existingPaid + payAmt);
            const newDueAmount = roundMoney(Math.max(0, item.currentDue - payAmt));
            const newPaymentStatus = newDueAmount === 0 ? "paid" : (newPaidAmount > 0 ? "partial" : "due");
            const paymentId = await generatePaymentId(localPaymentIds);

            const paymentEntry = {
                paymentId,
                voucherNo,
                type: "supplier_due_payment",
                method: paymentMethod,
                amount: payAmt,
                date: paymentDateObj,
                note,
                remainingDue: newDueAmount,
                paidBy: paidBy.name
            };

            const filter = item.hasExplicitDue
                ? { _id: item.pur._id, dueAmount: { $gte: payAmt - 0.005 } }
                : { _id: item.pur._id, $or: [{ dueAmount: { $exists: false } }, { dueAmount: null }] };

            const setPayload = {
                paidAmount: newPaidAmount,
                dueAmount: newDueAmount,
                paymentStatus: newPaymentStatus,
                updatedAt: now,
                ...(!item.pur.paymentMethod ? { paymentMethod } : {})
            };

            const updateOp = Array.isArray(item.pur.payments)
                ? { $set: setPayload, $push: { payments: paymentEntry } }
                : { $set: { ...setPayload, payments: [paymentEntry] } };

            plannedUpdates.push({
                purchaseId: item.pur._id,
                invoiceNo: item.pur.invoiceNo || "",
                productName: item.pur.productName || "",
                filter,
                updateOp,
                paymentEntry,
                paidApplied: payAmt,
                dueBefore: item.currentDue,
                remainingDue: newDueAmount
            });

            remainingToAllocate = roundMoney(Math.max(0, remainingToAllocate - payAmt));
        }

        const allocations = plannedUpdates.map((p) => ({
            purchaseId: p.purchaseId,
            invoiceNo: p.invoiceNo,
            productName: p.productName,
            paymentId: p.paymentEntry.paymentId,
            amountPaid: p.paidApplied,
            dueBefore: p.dueBefore,
            dueAfter: p.remainingDue
        }));

        const remainingSupplierDue = roundMoney(Math.max(0, totalSupplierDue - amount));
        const voucherDoc = {
            voucherNo,
            type: plannedUpdates.length > 1 ? "due_payment_fifo" : "due_payment_single",
            supplierId: supObjId,
            supplierName: supName || supplier.name || "Wholesale Vendor",
            supplierPhone: supplier.phone || "",
            totalAmount: amount,
            paymentMethod,
            paymentDate: paymentDateObj,
            note,
            supplierDueBefore: totalSupplierDue,
            supplierDueAfter: remainingSupplierDue,
            paidBy,
            allocations: allocations.map(({ purchaseId, invoiceNo, productName, paymentId, amountPaid, dueBefore, dueAfter }) => ({
                purchaseId,
                invoiceNo,
                productName,
                paymentId,
                amountPaid,
                dueBefore,
                dueAfter
            })),
            createdAt: now,
            updatedAt: now
        };

        const updatedPurchases = [];
        const session = getClient().startSession();
        try {
            await session.withTransaction(async () => {
                for (const plan of plannedUpdates) {
                    const updatedResult = await purchaseCollection.findOneAndUpdate(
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
                    updatedPurchases.push(updatedDoc);
                }
                await supplierPaymentCollection.insertOne(voucherDoc, { session });
            });
        } finally {
            await session.endSession();
        }

        res.send({
            success: true,
            message: remainingSupplierDue === 0
                ? "Supplier due settled in full"
                : `Paid ${amount} across ${allocations.length} invoice(s)`,
            voucherNo,
            voucher: voucherDoc,
            totalPaid: amount,
            remainingSupplierDue,
            paymentMethod,
            allocations,
            updatedPurchases
        });
    } catch (err) {
        if (err.statusCode === 409) {
            return res.status(409).send({ success: false, message: err.message });
        }
        console.error("Error paying supplier due:", err);
        res.status(500).send({ success: false, message: "Failed to record supplier due payment" });
    }
};

module.exports = {
    getSuppliers,
    getSupplierNames,
    getSupplierDetails,
    createSupplier,
    updateSupplier,
    deleteSupplier,
    paySupplierDue
};
