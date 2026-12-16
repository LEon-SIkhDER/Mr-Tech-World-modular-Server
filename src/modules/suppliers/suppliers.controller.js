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
                $addFields: {
                    pStats: { $arrayElemAt: ["$productStats", 0] },
                    purStats: { $arrayElemAt: ["$purchaseStats", 0] }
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
                    purchasesCount: { $ifNull: ["$purStats.purchasesCount", 0] }
                }
            },
            {
                $project: {
                    productStats: 0,
                    purchaseStats: 0,
                    pStats: 0,
                    purStats: 0,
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

module.exports = {
    getSuppliers,
    getSupplierNames,
    createSupplier,
    updateSupplier,
    deleteSupplier
};
