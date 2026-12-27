const { ObjectId } = require('mongodb');
const { getCollections } = require('../../config/db');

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
                                distinctProducts: { $addToSet: { $toString: "$productId" } }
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
                                status: "pending_supplier_return",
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
        const data = req.body;
        data.createdAt = new Date();
        data.updatedAt = new Date();
        const result = await supplierCollection.insertOne(data);
        res.send(result);
    } catch (err) {
        console.error("Error creating supplier:", err);
        res.status(500).send({ message: "Failed to create supplier" });
    }
};

const updateSupplier = async (req, res) => {
    const { purchaseCollection, supplierCollection } = getCollections();

    try {
        const { id } = req.params;
        if (!ObjectId.isValid(id)) {
            return res.status(400).send({ message: "Invalid supplier ID format" });
        }
        const data = req.body;
        if (!data.name || !data.name.trim()) {
            return res.status(400).send({ message: "Supplier name is required" });
        }
        if (!data.phone || !data.phone.trim()) {
            return res.status(400).send({ message: "Phone number is required" });
        }

        const existingSupplier = await supplierCollection.findOne({ _id: new ObjectId(id) });
        if (!existingSupplier) {
            return res.status(404).send({ message: "Supplier not found" });
        }

        const trimmedName = data.name.trim();
        const query = { _id: new ObjectId(id) };
        const updateDoc = {
            $set: {
                name: trimmedName,
                phone: data.phone.trim(),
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
            await purchaseCollection.updateMany(
                { $or: [{ supplierId: id }, { supplierId: new ObjectId(id) }, { supplier: existingSupplier.name }] },
                { $set: { supplier: trimmedName, supplierName: trimmedName } }
            ).catch(err => console.error("Error syncing purchase supplier references:", err));
        }

        res.send(result);
    } catch (err) {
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
        returnCollection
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

        const [purchases, directProducts, supplierReturns] = await Promise.all([
            purchaseCollection.find({ $or: purchaseOr }).sort({ createdAt: -1 }).toArray(),
            productCollection.find({ $or: productOr, status: { $ne: "deleted" } }).sort({ createdAt: -1 }).toArray(),
            returnCollection.find({ $or: returnOr }).sort({ createdAt: -1 }).toArray()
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

        // Group pending & settled returns by productIdStr
        const pendingReturns = [];
        const returnHistory = [];
        const returnsByProd = new Map();

        for (const ret of supplierReturns) {
            const pKey = ret.productIdStr || (ret.productId ? ret.productId.toString() : "");
            if (!returnsByProd.has(pKey)) {
                returnsByProd.set(pKey, { pendingQty: 0, damagedLossQty: 0, settledQty: 0, pendingRecords: [] });
            }
            const bucket = returnsByProd.get(pKey);
            const pQty = Math.max(1, Number(ret.pendingQuantity ?? ret.quantity) || 1);
            if (ret.status === "pending_supplier_return") {
                bucket.pendingQty += pQty;
                bucket.pendingRecords.push(ret);
                pendingReturns.push(ret);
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
                damagedLossQty: 0,
                settledQty: 0,
                pendingRecords: []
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
                damagedLossQty: retInfo.damagedLossQty,
                settledSupplierQty: retInfo.settledQty,
                pendingSupplierReturns: retInfo.pendingRecords,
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
            const due = Math.max(0, pur.dueAmount !== undefined ? Number(pur.dueAmount) : (cost - paid));

            totalInvestment += cost;
            totalPaid += paid;
            totalDue += due;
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

        const pendingReturnUnits = pendingReturns.reduce(
            (sum, r) => sum + Math.max(1, Number(r.pendingQuantity ?? r.quantity) || 1),
            0
        );
        const pendingReturnValue = pendingReturns.reduce(
            (sum, r) =>
                sum +
                Math.round(
                    (Number(r.unitPurchasePrice || r.unitCostPrice) || 0) *
                        Math.max(1, Number(r.pendingQuantity ?? r.quantity) || 1)
                ),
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
                pendingReturnUnits,
                pendingReturnValue,
                settledReturnUnits
            },
            pendingReturns,
            returnHistory,
            products: enrichedProducts,
            purchases: enrichedPurchases
        });
    } catch (err) {
        console.error("Error fetching supplier details:", err);
        res.status(500).send({ message: "Failed to fetch supplier details" });
    }
};

module.exports = {
    getSuppliers,
    getSupplierNames,
    getSupplierDetails,
    createSupplier,
    updateSupplier,
    deleteSupplier
};
