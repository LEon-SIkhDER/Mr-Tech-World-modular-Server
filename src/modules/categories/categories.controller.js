const { ObjectId } = require('mongodb');
const { getCollections } = require('../../config/db');

const getCategories = async (req, res) => {
    const { categoryCollection } = getCollections();

    try {
        const { search, q } = req.query;
        const searchQuery = (search || q || "").trim();

        const pipeline = [];

        // 1. Initial filter stage for search query (runs first to optimize performance before lookup)
        if (searchQuery) {
            const regex = new RegExp(searchQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
            pipeline.push({
                $match: {
                    $or: [
                        { name: regex },
                        { description: regex }
                    ]
                }
            });
        }

        // 2. High-performance lookup & inventory metrics calculation
        pipeline.push(
            {
                $lookup: {
                    from: "products",
                    let: { catIdStr: { $toString: "$_id" }, catId: "$_id", catName: "$name" },
                    pipeline: [
                        {
                            $match: {
                                $expr: {
                                    $or: [
                                        { $and: [{ $ne: ["$$catIdStr", null] }, { $eq: ["$category", "$$catIdStr"] }] },
                                        { $and: [{ $ne: ["$$catId", null] }, { $eq: ["$category", "$$catId"] }] },
                                        { $and: [{ $ne: ["$$catName", null] }, { $ne: ["$$catName", ""] }, { $eq: ["$category", "$$catName"] }] }
                                    ]
                                }
                            }
                        },
                        {
                            $project: {
                                _id: 1,
                                stock: {
                                    $cond: [
                                        { $gt: [{ $size: { $ifNull: ["$variants", []] } }, 0] },
                                        {
                                            $reduce: {
                                                input: { $ifNull: ["$variants", []] },
                                                initialValue: 0,
                                                in: { $add: ["$$value", { $toDouble: { $ifNull: ["$$this.quantity", 0] } }] }
                                            }
                                        },
                                        { $toDouble: { $ifNull: ["$quantity", 0] } }
                                    ]
                                }
                            }
                        },
                        {
                            $group: {
                                _id: null,
                                productsCount: { $sum: 1 },
                                totalStock: { $sum: "$stock" }
                            }
                        }
                    ],
                    as: "stats"
                }
            },
            {
                $addFields: {
                    statsDoc: { $arrayElemAt: ["$stats", 0] }
                }
            },
            {
                $addFields: {
                    productsCount: { $ifNull: ["$statsDoc.productsCount", 0] },
                    totalProducts: { $ifNull: ["$statsDoc.productsCount", 0] },
                    totalStock: { $ifNull: ["$statsDoc.totalStock", 0] }
                }
            },
            {
                $project: {
                    stats: 0,
                    statsDoc: 0
                }
            },
            {
                $sort: { createdAt: -1, _id: -1 }
            }
        );

        const result = await categoryCollection.aggregate(pipeline).toArray();
        res.send(result);
    } catch (err) {
        console.error("Error fetching categories:", err);
        res.status(500).send({ message: "Failed to fetch categories" });
    }
};

const getCategoryNames = async (req, res) => {
    const { categoryCollection } = getCollections();

    try {
        const { search, q } = req.query;
        const searchQuery = (search || q || "").trim();
        const query = {};
        if (searchQuery) {
            const regex = new RegExp(searchQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
            query.$or = [{ name: regex }, { description: regex }];
        }
        const projection = { projection: { name: 1 } };
        const result = await categoryCollection.find(query, projection).toArray();
        res.send(result);
    } catch (err) {
        console.error("Error fetching category names:", err);
        res.status(500).send({ message: "Failed to fetch category names" });
    }
};

const createCategory = async (req, res) => {
    const { categoryCollection } = getCollections();

    try {
        const data = req.body;
        data.createdAt = new Date();
        data.updatedAt = new Date();
        const result = await categoryCollection.insertOne(data);
        res.send(result);
    } catch (err) {
        console.error("Error creating category:", err);
        res.status(500).send({ message: "Failed to create category" });
    }
};

const updateCategory = async (req, res) => {
    const { categoryCollection, productCollection } = getCollections();

    try {
        const { id } = req.params;
        if (!ObjectId.isValid(id)) {
            return res.status(400).send({ message: "Invalid category ID format" });
        }

        const { name, description } = req.body;
        if (!name || !name.trim()) {
            return res.status(400).send({ message: "Category name is required" });
        }

        const existingCategory = await categoryCollection.findOne({ _id: new ObjectId(id) });
        if (!existingCategory) {
            return res.status(404).send({ message: "Category not found" });
        }

        const trimmedName = name.trim();
        const trimmedDesc = (description || "").trim();

        const updateDoc = {
            $set: {
                name: trimmedName,
                description: trimmedDesc,
                updatedAt: new Date()
            }
        };

        const result = await categoryCollection.updateOne({ _id: new ObjectId(id) }, updateDoc);

        // If category name changed, update product references that store category by name
        if (existingCategory.name && existingCategory.name !== trimmedName) {
            await productCollection.updateMany(
                { category: existingCategory.name },
                { $set: { category: trimmedName } }
            ).catch(err => console.error("Error syncing product category name references:", err));
        }

        res.send(result);
    } catch (err) {
        console.error("Error updating category:", err);
        res.status(500).send({ message: "Failed to update category" });
    }
};

const deleteCategory = async (req, res) => {
    const { categoryCollection } = getCollections();

    try {
        const { id } = req.params;
        if (!ObjectId.isValid(id)) {
            return res.status(400).send({ message: "Invalid category ID format" });
        }

        // 1. Single round-trip: Verifies existence AND counts linked products
        const [check] = await categoryCollection.aggregate([
            { $match: { _id: new ObjectId(id) } },
            {
                $lookup: {
                    from: "products",
                    let: { catId: "$_id", catStr: { $toString: "$_id" }, catName: "$name" },
                    pipeline: [
                        {
                            $match: {
                                $expr: {
                                    $or: [
                                        { $eq: ["$category", "$$catId"] },
                                        { $eq: ["$category", "$$catStr"] },
                                        { $eq: ["$category", "$$catName"] }
                                    ]
                                }
                            }
                        },
                        { $count: "count" }
                    ],
                    as: "productCheck"
                }
            }
        ]).toArray();

        // Category not found
        if (!check) {
            return res.status(404).send({ message: "Category not found" });
        }

        const assignedCount = check.productCheck[0]?.count || 0;
        if (assignedCount > 0) {
            return res.status(400).send({
                message: `Cannot delete category: ${assignedCount} product(s) are assigned to this category. Please reassign or delete them first.`
            });
        }

        // 2. Safe to delete (only 1 additional call)
        const result = await categoryCollection.deleteOne({ _id: new ObjectId(id) });
        res.send(result);
    } catch (err) {
        console.error("Error deleting category:", err);
        res.status(500).send({ message: "Failed to delete category" });
    }
};

const roundMoney = (v) => Math.round((Number(v) || 0) * 100) / 100;

const getCategoryDetails = async (req, res) => {
    const { categoryCollection, productCollection } = getCollections();

    try {
        const { id } = req.params;
        if (!ObjectId.isValid(id)) {
            return res.status(400).send({ message: "Invalid category ID format" });
        }

        const catObjId = new ObjectId(id);
        const category = await categoryCollection.findOne({ _id: catObjId });
        if (!category) {
            return res.status(404).send({ message: "Category not found" });
        }

        const catName = (category.name || "").trim();
        const escapedName = catName ? catName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : "";
        const exactNameRegex = escapedName ? new RegExp(`^${escapedName}$`, "i") : null;

        const categoryOr = [
            { category: id },
            { category: catObjId }
        ];
        if (exactNameRegex) {
            categoryOr.push({ category: exactNameRegex });
        }

        const products = await productCollection
            .find({ $or: categoryOr, status: { $ne: "deleted" } })
            .sort({ createdAt: -1 })
            .toArray();

        let activeProducts = 0;
        let inactiveProducts = 0;
        let totalVariants = 0;
        let totalStock = 0;
        let inStockProducts = 0;
        let lowStockProducts = 0;
        let outOfStockProducts = 0;
        let inventoryCostValue = 0;
        let projectedRetailValue = 0;
        let projectedMrpValue = 0;

        const brandMap = new Map();
        const alertCandidates = [];

        for (const prod of products) {
            const prodStatus = String(prod.status || "active").toLowerCase();
            if (prodStatus === "active") activeProducts += 1;
            else inactiveProducts += 1;

            const variants = Array.isArray(prod.variants) ? prod.variants : [];
            const minLevel = Math.max(0, Number(prod.minStockLevel ?? prod.lowStockAlert) || 5);
            let prodStock = 0;

            if (variants.length > 0) {
                totalVariants += variants.length;
                for (const v of variants) {
                    const vQty = Math.max(0, Number(v.quantity) || 0);
                    prodStock += vQty;

                    const batches = Array.isArray(v.batches) ? v.batches : [];
                    let vCost = 0;
                    if (batches.length > 0) {
                        for (const b of batches) {
                            const remQty = Math.max(0, Number(b.remainingQuantity) || 0);
                            if (remQty <= 0) continue;
                            const unitBuy = Math.max(0, Number(b.purchasePrice) || 0);
                            const remExtra = Math.max(0, Number(b.remainingExtraCost) || 0);
                            vCost += remQty * unitBuy + remExtra;
                        }
                    } else {
                        const fallbackBuy = Math.max(0, Number(v.purchasePrice) || 0);
                        vCost += vQty * fallbackBuy;
                    }

                    inventoryCostValue += vCost;
                    projectedRetailValue += vQty * Math.max(0, Number(v.retailPrice) || 0);
                    projectedMrpValue += vQty * Math.max(0, Number(v.mrp) || 0);
                }
            } else {
                totalVariants += 1;
                const pQty = Math.max(0, Number(prod.quantity) || 0);
                prodStock += pQty;
                inventoryCostValue += pQty * Math.max(0, Number(prod.purchasePrice) || 0);
                projectedRetailValue += pQty * Math.max(0, Number(prod.retailPrice) || 0);
                projectedMrpValue += pQty * Math.max(0, Number(prod.mrp) || 0);
            }

            totalStock += prodStock;

            if (prodStock <= 0) {
                outOfStockProducts += 1;
                alertCandidates.push({
                    _id: prod._id,
                    name: prod.name || "Unnamed Product",
                    brand: prod.brand || "",
                    model: prod.model || "",
                    stock: prodStock,
                    minStockLevel: minLevel,
                    alertType: "out_of_stock"
                });
            } else if (prodStock <= minLevel) {
                lowStockProducts += 1;
                alertCandidates.push({
                    _id: prod._id,
                    name: prod.name || "Unnamed Product",
                    brand: prod.brand || "",
                    model: prod.model || "",
                    stock: prodStock,
                    minStockLevel: minLevel,
                    alertType: "low_stock"
                });
            } else {
                inStockProducts += 1;
            }

            const brandName = String(prod.brand || "").trim() || "Unbranded";
            const bEntry = brandMap.get(brandName) || { brand: brandName, productCount: 0, totalStock: 0 };
            bEntry.productCount += 1;
            bEntry.totalStock += prodStock;
            brandMap.set(brandName, bEntry);
        }

        inventoryCostValue = roundMoney(inventoryCostValue);
        projectedRetailValue = roundMoney(projectedRetailValue);
        projectedMrpValue = roundMoney(projectedMrpValue);
        const projectedGrossProfit = roundMoney(projectedRetailValue - inventoryCostValue);
        const grossProfitMargin = projectedRetailValue > 0
            ? roundMoney((projectedGrossProfit / projectedRetailValue) * 100)
            : 0;

        const brandsBreakdown = Array.from(brandMap.values())
            .sort((a, b) => b.totalStock - a.totalStock || b.productCount - a.productCount)
            .slice(0, 10);

        const stockAlerts = alertCandidates
            .sort((a, b) => a.stock - b.stock)
            .slice(0, 8);

        res.send({
            success: true,
            category,
            stats: {
                totalProducts: products.length,
                activeProducts,
                inactiveProducts,
                totalVariants,
                totalStock,
                inStockProducts,
                lowStockProducts,
                outOfStockProducts,
                inventoryCostValue,
                projectedRetailValue,
                projectedMrpValue,
                projectedGrossProfit,
                grossProfitMargin
            },
            brandsBreakdown,
            stockAlerts
        });
    } catch (err) {
        console.error("Error fetching category details:", err);
        res.status(500).send({ message: "Failed to fetch category details" });
    }
};

module.exports = {
    getCategories,
    getCategoryNames,
    getCategoryDetails,
    createCategory,
    updateCategory,
    deleteCategory
};
