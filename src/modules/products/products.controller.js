const { ObjectId } = require('mongodb');
const { getCollections } = require('../../config/db');
const { generateVariantId } = require('../../utils/idGenerators');

const getProducts = async (req, res) => {
    const { productCollection, supplierCollection } = getCollections();

    try {
        const {
            search,
            category,
            supplier,
            supplierName,
            supplierId,
            stockStatus = "all",
            status = "all",
            page,
            limit,
            sortBy = "createdAt",
            sortOrder = "desc",
            paginate
        } = req.query;

        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.max(1, Math.min(100, parseInt(limit, 10) || 10));
        const skipNum = (pageNum - 1) * limitNum;

        // 1. Match Stage (Search, Category, Status & Supplier)
        const andConditions = [];

        if (search && search.trim()) {
            const cleanSearch = search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const searchRegex = new RegExp(cleanSearch, 'i');
            andConditions.push({
                $or: [
                    { name: searchRegex },
                    { brand: searchRegex },
                    { model: searchRegex },
                    { "variants.barcode": searchRegex }
                ]
            });
        }

        if (category && category !== 'all' && category.trim()) {
            const trimmedCat = category.trim();
            if (ObjectId.isValid(trimmedCat)) {
                andConditions.push({
                    $or: [
                        { category: trimmedCat },
                        { category: new ObjectId(trimmedCat) }
                    ]
                });
            } else {
                andConditions.push({ category: trimmedCat });
            }
        }

        if (status && status !== 'all' && status.trim()) {
            andConditions.push({ status: status.trim() });
        }

        // Pre-resolve supplier IDs & names once so Stage 1 $match uses indexes directly (avoids full-collection $lookup)
        const rawSupplier = (supplierName || supplier || supplierId || "").trim();
        if (rawSupplier && rawSupplier.toLowerCase() !== "all") {
            const supplierIdCandidates = [];
            const supplierNameCandidates = [];
            const cleanSup = rawSupplier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const supplierRegex = new RegExp(cleanSup, 'i');

            if (ObjectId.isValid(rawSupplier)) {
                const supObjId = new ObjectId(rawSupplier);
                supplierIdCandidates.push(rawSupplier, supObjId);
                const supDoc = await supplierCollection.findOne(
                    { _id: supObjId },
                    { projection: { name: 1 } }
                );
                if (supDoc?.name) {
                    supplierNameCandidates.push(supDoc.name);
                }
            } else {
                const matchedSuppliers = await supplierCollection
                    .find({ name: supplierRegex }, { projection: { _id: 1, name: 1 } })
                    .toArray();

                for (const s of matchedSuppliers) {
                    supplierIdCandidates.push(s._id, s._id.toString());
                    if (s.name) supplierNameCandidates.push(s.name);
                }
            }

            const supplierOrConditions = [];
            if (supplierIdCandidates.length > 0) {
                supplierOrConditions.push({ "variants.batches.supplierId": { $in: supplierIdCandidates } });
            }
            if (supplierNameCandidates.length > 0) {
                supplierOrConditions.push(
                    { "variants.batches.supplierName": { $in: supplierNameCandidates } },
                    { "variants.batches.supplier": { $in: supplierNameCandidates } },
                    { supplierName: { $in: supplierNameCandidates } },
                    { supplier: { $in: supplierNameCandidates } }
                );
            } else if (!ObjectId.isValid(rawSupplier)) {
                supplierOrConditions.push(
                    { "variants.batches.supplierName": supplierRegex },
                    { "variants.batches.supplier": supplierRegex },
                    { supplierName: supplierRegex },
                    { supplier: supplierRegex }
                );
            }

            if (supplierOrConditions.length > 0) {
                andConditions.push({ $or: supplierOrConditions });
            }
        }

        const matchStage = andConditions.length > 0 ? { $and: andConditions } : {};

        // 2. Sorting Stage
        const sortDirection = sortOrder === "asc" ? 1 : -1;
        let sortStage = { createdAt: -1 };
        if (sortBy === "name") {
            sortStage = { name: sortDirection };
        } else if (sortBy === "stock" || sortBy === "totalStock") {
            sortStage = { totalStock: sortDirection };
        } else {
            sortStage = { [sortBy]: sortDirection };
        }

        // 3. Optimized Aggregation Pipeline
        const pipeline = [
            { $match: matchStage },
            {
                $addFields: {
                    variants: { $ifNull: ["$variants", []] },
                    totalStock: {
                        $reduce: {
                            input: { $ifNull: ["$variants", []] },
                            initialValue: 0,
                            in: { $add: ["$$value", { $toDouble: { $ifNull: ["$$this.quantity", 0] } }] }
                        }
                    }
                }
            }
        ];

        // Filter by stock status if provided
        if (stockStatus && stockStatus !== 'all') {
            if (stockStatus === 'inStock') {
                pipeline.push({ $match: { totalStock: { $gt: 0 } } });
            } else if (stockStatus === 'lowStock') {
                pipeline.push({ $match: { totalStock: { $gt: 0, $lte: 10 } } });
            } else if (stockStatus === 'outOfStock') {
                pipeline.push({ $match: { totalStock: { $lte: 0 } } });
            }
        }

        pipeline.push({ $sort: sortStage });

        // Check if consumer specifically requested an unpaginated flat array
        const isExplicitlyUnpaginated = paginate === 'false' || req.query.all === 'true';

        // Project and compute rich product details
        const projectProductDetailsStages = [
            {
                $lookup: {
                    from: "categories",
                    let: { catId: "$category" },
                    pipeline: [
                        {
                            $match: {
                                $expr: {
                                    $or: [
                                        { $eq: ["$_id", "$$catId"] },
                                        { $eq: [{ $toString: "$_id" }, { $toString: "$$catId" }] },
                                        { $eq: ["$name", "$$catId"] }
                                    ]
                                }
                            }
                        }
                    ],
                    as: "categoryDoc"
                }
            },
            {
                $addFields: {
                    categoryName: {
                        $ifNull: [{ $arrayElemAt: ["$categoryDoc.name", 0] }, "Uncategorized"]
                    },
                    variantsCount: { $size: "$variants" },
                    validRetailPrices: {
                        $filter: {
                            input: "$variants.retailPrice",
                            as: "p",
                            cond: { $gt: ["$$p", 0] }
                        }
                    },
                    validMrps: {
                        $filter: {
                            input: "$variants.mrp",
                            as: "m",
                            cond: { $gt: ["$$m", 0] }
                        }
                    },
                    image: {
                        $let: {
                            vars: {
                                firstItem: {
                                    $cond: [
                                        { $isArray: "$images" },
                                        { $arrayElemAt: ["$images", 0] },
                                        { $ifNull: ["$images", "$image"] }
                                    ]
                                }
                            },
                            in: {
                                $cond: [
                                    { $eq: [{ $type: "$$firstItem" }, "object"] },
                                    { $ifNull: ["$$firstItem.url", ""] },
                                    {
                                        $cond: [
                                            { $eq: [{ $type: "$$firstItem" }, "string"] },
                                            "$$firstItem",
                                            ""
                                        ]
                                    }
                                ]
                            }
                        }
                    },
                    // Exclude batches & imeis for security and light-speed payload
                    variants: {
                        $map: {
                            input: "$variants",
                            as: "v",
                            in: {
                                title: "$$v.title",
                                barcode: { $ifNull: ["$$v.barcode", ""] },
                                quantity: { $ifNull: ["$$v.quantity", 0] },
                                retailPrice: { $ifNull: ["$$v.retailPrice", 0] },
                                mrp: { $ifNull: ["$$v.mrp", 0] },
                                combination: { $ifNull: ["$$v.combination", []] },
                                attributes: { $ifNull: ["$$v.attributes", []] }
                            }
                        }
                    }
                }
            },
            {
                $addFields: {
                    minRetailPrice: { $ifNull: [{ $min: "$validRetailPrices" }, 0] },
                    maxRetailPrice: { $ifNull: [{ $max: "$validRetailPrices" }, 0] },
                    minMrp: { $ifNull: [{ $min: "$validMrps" }, 0] },
                    maxMrp: { $ifNull: [{ $max: "$validMrps" }, 0] }
                }
            },
            {
                $addFields: {
                    retailPriceRange: {
                        min: "$minRetailPrice",
                        max: "$maxRetailPrice",
                        formatted: {
                            $cond: [
                                { $gt: ["$maxRetailPrice", 0] },
                                {
                                    $cond: [
                                        { $eq: ["$minRetailPrice", "$maxRetailPrice"] },
                                        { $concat: ["৳", { $toString: "$minRetailPrice" }] },
                                        { $concat: ["৳", { $toString: "$minRetailPrice" }, " - ৳", { $toString: "$maxRetailPrice" }] }
                                    ]
                                },
                                "N/A"
                            ]
                        }
                    },
                    mrpRange: {
                        min: "$minMrp",
                        max: "$maxMrp",
                        formatted: {
                            $cond: [
                                { $gt: ["$maxMrp", 0] },
                                {
                                    $cond: [
                                        { $eq: ["$minMrp", "$maxMrp"] },
                                        { $concat: ["৳", { $toString: "$minMrp" }] },
                                        { $concat: ["৳", { $toString: "$minMrp" }, " - ৳", { $toString: "$maxMrp" }] }
                                    ]
                                },
                                "N/A"
                            ]
                        }
                    }
                }
            },
            {
                $project: {
                    categoryDoc: 0,
                    validRetailPrices: 0,
                    validMrps: 0
                }
            }
        ];

        if (isExplicitlyUnpaginated) {
            const unpaginatedPipeline = [...pipeline, ...projectProductDetailsStages];
            const products = await productCollection.aggregate(unpaginatedPipeline).toArray();
            return res.send(products);
        }

        // High-performance facet pagination: lookup only on the paginated slice
        pipeline.push({
            $facet: {
                metadata: [{ $count: "total" }],
                products: [
                    { $skip: skipNum },
                    { $limit: limitNum },
                    ...projectProductDetailsStages
                ]
            }
        });

        const [facetResult] = await productCollection.aggregate(pipeline).toArray();
        const totalProductCounts = facetResult?.metadata?.[0]?.total || 0;
        const products = facetResult?.products || [];
        const totalPages = Math.ceil(totalProductCounts / limitNum) || 1;

        res.send({
            products,
            totalProductCounts,
            totalPages,
            currentPage: pageNum,
            limit: limitNum
        });
    } catch (err) {
        console.error("Error fetching products:", err);
        res.status(500).send({ message: "Failed to fetch products" });
    }
};

const getProductVariants = async (req, res) => {
    const { productCollection } = getCollections();

    try {
        const { id } = req.params;
        if (!ObjectId.isValid(id)) {
            return res.status(400).send({ message: "Invalid product ID format" });
        }
        const query = { _id: new ObjectId(id) };
        const projection = {
            projection: {
                name: 1,
                productType: 1,
                hasImei: 1,
                variantAttributes: 1,
                variantTypes: 1,
                variants: 1
            }
        };
        const result = await productCollection.findOne(query, projection);
        if (!result) {
            return res.status(404).send({ message: "Product not found" });
        }
        res.send(result);
    } catch (err) {
        console.error("Error fetching product variants:", err);
        res.status(500).send({ message: "Failed to fetch variants" });
    }
};

const getPosProducts = async (req, res) => {
    const { productCollection } = getCollections();

    try {
        const { search, category, limit, skip } = req.query;
        const andConditions = [{ status: "active" }];

        if (search && String(search).trim()) {
            const cleanSearch = String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const searchRegex = new RegExp(cleanSearch, 'i');
            andConditions.push({
                $or: [
                    { name: searchRegex },
                    { "variants.imeis.imei1": searchRegex },
                    { "variants.imeis.imei2": searchRegex },
                    { "variants.imeis.imei": searchRegex },
                    { "variants.imeis": searchRegex },
                    { "imeis.imei1": searchRegex },
                    { "imeis.imei2": searchRegex },
                    { "imeis": searchRegex }
                ]
            });
        }

        if (category && category !== 'all' && String(category).trim()) {
            const trimmedCat = String(category).trim();
            if (ObjectId.isValid(trimmedCat)) {
                andConditions.push({
                    $or: [
                        { category: trimmedCat },
                        { category: new ObjectId(trimmedCat) }
                    ]
                });
            } else {
                andConditions.push({ category: trimmedCat });
            }
        }

        const query = andConditions.length === 1 ? andConditions[0] : { $and: andConditions };

        const skipNum = Number(skip) || 0;
        const limitNum = Number(limit) || 12;

        const [totalProductCounts, products] = await Promise.all([
            productCollection.countDocuments(query),
            productCollection.aggregate([
                { $match: query },
                { $skip: skipNum },
                { $limit: limitNum },
                {
                    $set: {
                        image: {
                            $getField: {
                                field: "url",
                                input: { $arrayElemAt: ["$images", 0] }
                            }
                        }
                    }
                },
                {
                    $project: {
                        images: 0
                    }
                }
            ]).toArray()
        ]);

        res.send({
            products,
            totalProductCounts
        });
    } catch (err) {
        console.error("Error fetching POS products:", err);
        res.status(500).send({ message: "Failed to fetch products" });
    }
};

const getProductNamesAndIds = async (req, res) => {
    const { productCollection } = getCollections();

    try {
        const { status } = req.query;
        const query = {};
        if (status && status !== "all") {
            query.status = status;
        }
        const projection = { projection: { name: 1, productType: 1, status: 1 } };
        const result = await productCollection.find(query, projection).toArray();
        res.send(result);
    } catch (err) {
        console.error("Error fetching products name and ID:", err);
        res.status(500).send({ message: "Failed to fetch products" });
    }
};

const scanProductBarcode = async (req, res) => {
    const { productCollection } = getCollections();

    try {
        const { barcode } = req.params;
        const cleanBarcode = String(barcode || '').trim();
        const cleanId = cleanBarcode;
        if (!cleanBarcode) {
            return res.status(400).send({ message: "Barcode is required" });
        }

        const idRegex = new RegExp(`^${cleanId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');

        const query = {
            $or: [
                { "variants.barcode": idRegex },
                { barcode: idRegex },
                { "variants.imeis.imei1": idRegex },
                { "variants.imeis.imei2": idRegex },
                { "variants.imeis": idRegex }
            ]
        };

        const projection = {
            projection: {
                name: 1,
                brand: 1,
                model: 1,
                images: 1,
                image: 1,
                hasImei: 1,
                warranty: 1,
                productType: 1,
                barcode: 1,
                retailPrice: 1,
                mrp: 1,
                quantity: 1,
                status: 1,
                variants: {
                    $elemMatch: {
                        $or: [
                            { barcode: idRegex },
                            { "imeis.imei1": idRegex },
                            { "imeis.imei2": idRegex },
                            { imeis: idRegex }
                        ]
                    }
                }
            }
        };

        const product = await productCollection.findOne(query, projection);
        if (!product) {
            return res.status(404).send({ message: "Product not found" });
        }

        if (product.status && product.status !== "active") {
            return res.status(400).send({ message: `"${product.name || 'Product'}" is inactive and cannot be sold` });
        }

        const variant = Array.isArray(product.variants) && product.variants.length > 0
            ? product.variants[0]
            : {
                title: 'Standard',
                barcode: product.barcode || cleanId,
                retailPrice: Number(product.retailPrice) || 0,
                mrp: Number(product.mrp) || 0,
                quantity: Number(product.quantity) || 0,
                imeis: Array.isArray(product.imeis) ? product.imeis : []
            };

        const currentPriceType = req.query.priceType === 'retailPrice' ? 'retailPrice' : 'mrp';
        const retailPrice = Number(variant.retailPrice) || Number(product.retailPrice) || 0;
        const mrp = Number(variant.mrp) || Number(product.mrp) || retailPrice;
        const unitPrice = currentPriceType === 'retailPrice' ? retailPrice : mrp;
        const availableStock = Number(variant.quantity) || 0;

        let image = '';
        if (typeof product.image === 'string' && product.image) {
            image = product.image;
        } else if (Array.isArray(product.images) && product.images.length > 0) {
            const firstImg = product.images[0];
            image = typeof firstImg === 'object' && firstImg !== null ? (firstImg.url || '') : String(firstImg || '');
        }

        const itemKey = variant.variantId
            ? `${product._id}-${variant.variantId}`
            : `${product._id}-${variant.barcode || variant.title || 'default'}`;

        // Check if scanned code matches any IMEI of the variant
        let selectedImeis = [];
        const matchedImeiObj = Array.isArray(variant.imeis) && variant.imeis.find(item => {
            if (typeof item === 'object' && item !== null) {
                return (item.imei1 && item.imei1.toLowerCase() === cleanId.toLowerCase()) ||
                    (item.imei2 && item.imei2.toLowerCase() === cleanId.toLowerCase());
            }
            return String(item || '').toLowerCase() === cleanId.toLowerCase();
        });
        if (matchedImeiObj) {
            const matchedVal = typeof matchedImeiObj === 'object'
                ? (matchedImeiObj.imei1?.toLowerCase() === cleanId.toLowerCase() ? matchedImeiObj.imei1 : matchedImeiObj.imei2)
                : matchedImeiObj;
            selectedImeis = [matchedVal];
        }

        const cartData = {
            itemKey,
            productId: product._id,
            variantId: variant.variantId || '',
            name: product.name || 'Unnamed Product',
            brand: product.brand || '',
            model: product.model || '',
            image,
            variantTitle: variant.title || '',
            barcode: variant.barcode || cleanId,
            retailPrice,
            mrp,
            priceType: currentPriceType,
            unitPrice,
            quantity: 1,
            total: unitPrice,
            maxStock: availableStock,
            hasImei: Boolean(product.hasImei),
            availableImeis: Array.isArray(variant.imeis) ? variant.imeis : [],
            selectedImeis,
            warranty: product.warranty || 0
        };

        res.send(cartData);
    } catch (err) {
        console.error("Error scanning product barcode:", err);
        res.status(500).send({ message: "Failed to scan product barcode" });
    }
};

const getProductById = async (req, res) => {
    const { productCollection } = getCollections();

    try {
        const { id } = req.params;
        if (!ObjectId.isValid(id)) {
            return res.status(400).send({ message: "Invalid product ID format" });
        }
        const objectId = new ObjectId(id);

        const pipeline = [
            // 1. Target single product by primary key index (_id)
            { $match: { _id: objectId } },

            // 2. Lookup Category details (handling ObjectId, string ID, or name)
            {
                $lookup: {
                    from: "categories",
                    let: { catId: "$category" },
                    pipeline: [
                        {
                            $match: {
                                $expr: {
                                    $or: [
                                        { $eq: ["$_id", "$$catId"] },
                                        { $eq: [{ $toString: "$_id" }, { $toString: "$$catId" }] },
                                        { $eq: ["$name", "$$catId"] }
                                    ]
                                }
                            }
                        }
                    ],
                    as: "categoryDoc"
                }
            },

            // 3. Extract all unique supplier IDs from all variant batches for batch-supplier lookup
            {
                $lookup: {
                    from: "suppliers",
                    let: {
                        supplierIds: {
                            $reduce: {
                                input: { $ifNull: ["$variants", []] },
                                initialValue: [],
                                in: {
                                    $concatArrays: [
                                        "$$value",
                                        {
                                            $map: {
                                                input: { $ifNull: ["$$this.batches", []] },
                                                as: "b",
                                                in: "$$b.supplierId"
                                            }
                                        }
                                    ]
                                }
                            }
                        }
                    },
                    pipeline: [
                        {
                            $match: {
                                $expr: {
                                    $or: [
                                        { $in: ["$_id", "$$supplierIds"] },
                                        {
                                            $in: [
                                                { $toString: "$_id" },
                                                {
                                                    $map: {
                                                        input: {
                                                            $filter: {
                                                                input: "$$supplierIds",
                                                                as: "s",
                                                                cond: { $ne: ["$$s", null] }
                                                            }
                                                        },
                                                        as: "sid",
                                                        in: { $toString: "$$sid" }
                                                    }
                                                }
                                            ]
                                        }
                                    ]
                                }
                            }
                        },
                        {
                            $project: {
                                _id: 1,
                                name: 1,
                                phone: 1,
                                email: 1,
                                contactPerson: 1
                            }
                        }
                    ],
                    as: "suppliersDoc"
                }
            },

            // 4. Transform and enrich variants, batches, and IMEIs
            {
                $addFields: {
                    categoryDetails: { $ifNull: [{ $arrayElemAt: ["$categoryDoc", 0] }, null] },
                    categoryName: {
                        $ifNull: [{ $arrayElemAt: ["$categoryDoc.name", 0] }, "Uncategorized"]
                    },
                    variants: {
                        $map: {
                            input: { $ifNull: ["$variants", []] },
                            as: "v",
                            in: {
                                $let: {
                                    vars: {
                                        enrichedBatches: {
                                            $map: {
                                                input: { $ifNull: ["$$v.batches", []] },
                                                as: "b",
                                                in: {
                                                    $let: {
                                                        vars: {
                                                            matchedSup: {
                                                                $arrayElemAt: [
                                                                    {
                                                                        $filter: {
                                                                            input: "$suppliersDoc",
                                                                            as: "sup",
                                                                            cond: {
                                                                                $or: [
                                                                                    { $eq: ["$$sup._id", "$$b.supplierId"] },
                                                                                    {
                                                                                        $and: [
                                                                                            { $ne: ["$$b.supplierId", null] },
                                                                                            { $eq: [{ $toString: "$$sup._id" }, { $toString: "$$b.supplierId" }] }
                                                                                        ]
                                                                                    }
                                                                                ]
                                                                            }
                                                                        }
                                                                    },
                                                                    0
                                                                ]
                                                            },
                                                            remQty: { $toDouble: { $ifNull: ["$$b.remainingQuantity", 0] } },
                                                            unitCost: { $toDouble: { $ifNull: ["$$b.purchasePrice", 0] } }
                                                        },
                                                        in: {
                                                            batchId: { $ifNull: ["$$b.batchId", ""] },
                                                            invoiceNo: { $ifNull: ["$$b.invoiceNo", ""] },
                                                            supplierId: { $ifNull: ["$$b.supplierId", null] },
                                                            supplierName: { $ifNull: ["$$matchedSup.name", "Default / Initial Supplier"] },
                                                            supplierPhone: { $ifNull: ["$$matchedSup.phone", ""] },
                                                            supplierEmail: { $ifNull: ["$$matchedSup.email", ""] },
                                                            supplierContactPerson: { $ifNull: ["$$matchedSup.contactPerson", ""] },
                                                            purchasePrice: "$$unitCost",
                                                            receivedQuantity: { $toDouble: { $ifNull: ["$$b.receivedQuantity", 0] } },
                                                            remainingQuantity: "$$remQty",
                                                            totalCostValue: { $multiply: ["$$remQty", "$$unitCost"] },
                                                            purchaseDate: { $ifNull: ["$$b.purchaseDate", "$$b.createdAt"] },
                                                            createdAt: { $ifNull: ["$$b.createdAt", null] },
                                                            imeis: { $ifNull: ["$$b.imeis", []] }
                                                        }
                                                    }
                                                }
                                            }
                                        },
                                        varQty: { $toDouble: { $ifNull: ["$$v.quantity", 0] } },
                                        retPrice: { $toDouble: { $ifNull: ["$$v.retailPrice", 0] } },
                                        mrpPrice: { $toDouble: { $ifNull: ["$$v.mrp", 0] } }
                                    },
                                    in: {
                                        $let: {
                                            vars: {
                                                varCostValue: {
                                                    $reduce: {
                                                        input: "$$enrichedBatches",
                                                        initialValue: 0,
                                                        in: { $add: ["$$value", { $ifNull: ["$$this.totalCostValue", 0] }] }
                                                    }
                                                }
                                            },
                                            in: {
                                                title: { $ifNull: ["$$v.title", "Standard"] },
                                                combination: { $ifNull: ["$$v.combination", []] },
                                                attributes: { $ifNull: ["$$v.attributes", []] },
                                                barcode: { $ifNull: ["$$v.barcode", ""] },
                                                quantity: "$$varQty",
                                                retailPrice: "$$retPrice",
                                                mrp: "$$mrpPrice",
                                                batches: "$$enrichedBatches",
                                                imeis: { $ifNull: ["$$v.imeis", []] },
                                                inventoryCostValue: "$$varCostValue",
                                                projectedRevenue: { $multiply: ["$$varQty", "$$retPrice"] },
                                                avgCostPrice: {
                                                    $cond: [
                                                        { $gt: ["$$varQty", 0] },
                                                        { $round: [{ $divide: ["$$varCostValue", "$$varQty"] }, 2] },
                                                        {
                                                            $cond: [
                                                                { $gt: [{ $size: "$$enrichedBatches" }, 0] },
                                                                { $arrayElemAt: ["$$enrichedBatches.purchasePrice", 0] },
                                                                0
                                                            ]
                                                        }
                                                    ]
                                                },
                                                marginAmount: {
                                                    $cond: [
                                                        { $gt: ["$$varQty", 0] },
                                                        { $round: [{ $subtract: ["$$retPrice", { $divide: ["$$varCostValue", "$$varQty"] }] }, 2] },
                                                        0
                                                    ]
                                                },
                                                marginPercentage: {
                                                    $cond: [
                                                        { $and: [{ $gt: ["$$varQty", 0] }, { $gt: ["$$retPrice", 0] }] },
                                                        {
                                                            $round: [
                                                                {
                                                                    $multiply: [
                                                                        {
                                                                            $divide: [
                                                                                { $subtract: ["$$retPrice", { $divide: ["$$varCostValue", "$$varQty"] }] },
                                                                                "$$retPrice"
                                                                            ]
                                                                        },
                                                                        100
                                                                    ]
                                                                },
                                                                2
                                                            ]
                                                        },
                                                        0
                                                    ]
                                                },
                                                createdAt: "$$v.createdAt",
                                                updatedAt: "$$v.updatedAt"
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            },

            // 5. Compute global inventory, prices, cost basis, and metrics across all variants
            {
                $addFields: {
                    totalStock: {
                        $reduce: {
                            input: "$variants",
                            initialValue: 0,
                            in: { $add: ["$$value", { $ifNull: ["$$this.quantity", 0] }] }
                        }
                    },
                    variantsCount: { $size: "$variants" },
                    totalInventoryCost: {
                        $reduce: {
                            input: "$variants",
                            initialValue: 0,
                            in: { $add: ["$$value", { $ifNull: ["$$this.inventoryCostValue", 0] }] }
                        }
                    },
                    totalProjectedRevenue: {
                        $reduce: {
                            input: "$variants",
                            initialValue: 0,
                            in: { $add: ["$$value", { $ifNull: ["$$this.projectedRevenue", 0] }] }
                        }
                    },
                    validRetailPrices: {
                        $filter: {
                            input: "$variants.retailPrice",
                            as: "p",
                            cond: { $gt: ["$$p", 0] }
                        }
                    },
                    validMrps: {
                        $filter: {
                            input: "$variants.mrp",
                            as: "m",
                            cond: { $gt: ["$$m", 0] }
                        }
                    },
                    validPurchasePrices: {
                        $reduce: {
                            input: "$variants",
                            initialValue: [],
                            in: {
                                $concatArrays: [
                                    "$$value",
                                    {
                                        $filter: {
                                            input: {
                                                $map: {
                                                    input: { $ifNull: ["$$this.batches", []] },
                                                    as: "b",
                                                    in: "$$b.purchasePrice"
                                                }
                                            },
                                            as: "cost",
                                            cond: { $gt: ["$$cost", 0] }
                                        }
                                    }
                                ]
                            }
                        }
                    },
                    // Flatten all batches across variants for immediate table rendering
                    allBatches: {
                        $reduce: {
                            input: "$variants",
                            initialValue: [],
                            in: {
                                $concatArrays: [
                                    "$$value",
                                    {
                                        $map: {
                                            input: { $ifNull: ["$$this.batches", []] },
                                            as: "batch",
                                            in: {
                                                batchId: "$$batch.batchId",
                                                invoiceNo: "$$batch.invoiceNo",
                                                variantTitle: "$$this.title",
                                                variantBarcode: "$$this.barcode",
                                                supplierId: "$$batch.supplierId",
                                                supplierName: "$$batch.supplierName",
                                                supplierPhone: "$$batch.supplierPhone",
                                                supplierEmail: "$$batch.supplierEmail",
                                                purchasePrice: "$$batch.purchasePrice",
                                                receivedQuantity: "$$batch.receivedQuantity",
                                                remainingQuantity: "$$batch.remainingQuantity",
                                                totalCostValue: "$$batch.totalCostValue",
                                                purchaseDate: "$$batch.purchaseDate",
                                                imeis: "$$batch.imeis"
                                            }
                                        }
                                    }
                                ]
                            }
                        }
                    },
                    // Flatten all active remaining IMEIs across variants for instant barcode scanner/inventory search
                    allImeis: {
                        $reduce: {
                            input: "$variants",
                            initialValue: [],
                            in: {
                                $concatArrays: [
                                    "$$value",
                                    {
                                        $map: {
                                            input: { $ifNull: ["$$this.imeis", []] },
                                            as: "im",
                                            in: {
                                                imei1: {
                                                    $cond: [
                                                        { $eq: [{ $type: "$$im" }, "string"] },
                                                        "$$im",
                                                        { $ifNull: ["$$im.imei1", "$$im.imei"] }
                                                    ]
                                                },
                                                imei2: {
                                                    $cond: [
                                                        { $eq: [{ $type: "$$im" }, "string"] },
                                                        "",
                                                        { $ifNull: ["$$im.imei2", ""] }
                                                    ]
                                                },
                                                variantTitle: "$$this.title",
                                                variantBarcode: "$$this.barcode",
                                                status: "available"
                                            }
                                        }
                                    }
                                ]
                            }
                        }
                    }
                }
            },

            // 6. Compute price ranges, gross profit, margin, and stock status
            {
                $addFields: {
                    minRetailPrice: { $ifNull: [{ $min: "$validRetailPrices" }, 0] },
                    maxRetailPrice: { $ifNull: [{ $max: "$validRetailPrices" }, 0] },
                    minMrp: { $ifNull: [{ $min: "$validMrps" }, 0] },
                    maxMrp: { $ifNull: [{ $max: "$validMrps" }, 0] },
                    minPurchasePrice: { $ifNull: [{ $min: "$validPurchasePrices" }, 0] },
                    maxPurchasePrice: { $ifNull: [{ $max: "$validPurchasePrices" }, 0] },
                    batchesCount: { $size: "$allBatches" },
                    activeImeisCount: { $size: "$allImeis" },
                    projectedGrossProfit: { $subtract: ["$totalProjectedRevenue", "$totalInventoryCost"] }
                }
            },

            // 7. Add human-friendly formatted ranges, sorted batches, and stock status
            {
                $addFields: {
                    retailPriceRange: {
                        min: "$minRetailPrice",
                        max: "$maxRetailPrice",
                        formatted: {
                            $cond: [
                                { $gt: ["$maxRetailPrice", 0] },
                                {
                                    $cond: [
                                        { $eq: ["$minRetailPrice", "$maxRetailPrice"] },
                                        { $concat: ["৳", { $toString: "$minRetailPrice" }] },
                                        { $concat: ["৳", { $toString: "$minRetailPrice" }, " - ৳", { $toString: "$maxRetailPrice" }] }
                                    ]
                                },
                                "N/A"
                            ]
                        }
                    },
                    mrpRange: {
                        min: "$minMrp",
                        max: "$maxMrp",
                        formatted: {
                            $cond: [
                                { $gt: ["$maxMrp", 0] },
                                {
                                    $cond: [
                                        { $eq: ["$minMrp", "$maxMrp"] },
                                        { $concat: ["৳", { $toString: "$minMrp" }] },
                                        { $concat: ["৳", { $toString: "$minMrp" }, " - ৳", { $toString: "$maxMrp" }] }
                                    ]
                                },
                                "N/A"
                            ]
                        }
                    },
                    purchasePriceRange: {
                        min: "$minPurchasePrice",
                        max: "$maxPurchasePrice",
                        formatted: {
                            $cond: [
                                { $gt: ["$maxPurchasePrice", 0] },
                                {
                                    $cond: [
                                        { $eq: ["$minPurchasePrice", "$maxPurchasePrice"] },
                                        { $concat: ["৳", { $toString: "$minPurchasePrice" }] },
                                        { $concat: ["৳", { $toString: "$minPurchasePrice" }, " - ৳", { $toString: "$maxPurchasePrice" }] }
                                    ]
                                },
                                "N/A"
                            ]
                        }
                    },
                    grossProfitMargin: {
                        $cond: [
                            { $gt: ["$totalProjectedRevenue", 0] },
                            {
                                $round: [
                                    {
                                        $multiply: [
                                            { $divide: ["$projectedGrossProfit", "$totalProjectedRevenue"] },
                                            100
                                        ]
                                    },
                                    2
                                ]
                            },
                            0
                        ]
                    },
                    stockStatus: {
                        $cond: [
                            { $gt: ["$totalStock", 10] },
                            "inStock",
                            {
                                $cond: [
                                    { $gt: ["$totalStock", 0] },
                                    "lowStock",
                                    "outOfStock"
                                ]
                            }
                        ]
                    },
                    allBatches: {
                        $sortArray: {
                            input: "$allBatches",
                            sortBy: { purchaseDate: -1 }
                        }
                    }
                }
            },

            // 8. Clean up intermediate lookup arrays and temporary price arrays
            {
                $project: {
                    categoryDoc: 0,
                    suppliersDoc: 0,
                    validRetailPrices: 0,
                    validMrps: 0,
                    validPurchasePrices: 0
                }
            }
        ];

        const [result] = await productCollection.aggregate(pipeline).toArray();
        if (!result) {
            return res.status(404).send({ message: "Product not found" });
        }
        res.send(result);
    } catch (err) {
        console.error("Error fetching aggregated product details by ID:", err);
        res.status(500).send({ message: "Failed to fetch product details" });
    }
};

const getProductCombinations = async (req, res) => {
    const { productCollection } = getCollections();

    try {
        const { id } = req.params;
        if (!ObjectId.isValid(id)) {
            return res.status(400).send({ message: "Invalid product ID" });
        }
        const query = { _id: new ObjectId(id) };
        const projection = {
            projection: {
                name: 1,
                hasImei: 1,
                variantTypes: 1,
                variants: 1,
                warranty: 1,
                brand: 1,
                model: 1
            }
        };
        const product = await productCollection.findOne(query, projection);
        if (!product) {
            return res.status(404).send({ message: "Product not found" });
        }
        res.send({
            productId: product._id,
            name: product.name,
            hasImei: Boolean(product.hasImei),
            variantTypes: product.variantTypes || [],
            variants: product.variants || []
        });
    } catch (err) {
        console.error("Error fetching product combinations:", err);
        res.status(500).send({ message: "Failed to fetch combinations" });
    }
};

const redirectProductCombinations = async (req, res) => {
    res.redirect(307, `/product/${req.params.id}/combinations`);
};

const createProduct = async (req, res) => {
    const { productCollection } = getCollections();

    try {
        const data = req.body;
        if (Array.isArray(data.variants)) {
            const localIds = new Set();
            data.variants = await Promise.all(data.variants.map(async (v) => {
                const variantId = v.variantId || await generateVariantId(localIds);
                localIds.add(variantId);
                return {
                    ...v,
                    variantId
                };
            }));
        }
        if (!data.status || typeof data.status !== 'string') {
            data.status = "active";
        }
        data.isExchange = Boolean(data.isExchange);
        data.exchangeNo = data.isExchange ? (data.exchangeNo || null) : null;
        data.createdAt = new Date();
        data.updatedAt = new Date();
        const result = await productCollection.insertOne(data);
        res.send(result);
    } catch (err) {
        console.error("Error creating product:", err);
        res.status(500).send({ message: "Failed to create product" });
    }
};

const updateProductStatus = async (req, res) => {
    const { productCollection, purchaseCollection } = getCollections();

    try {
        const { id } = req.params;
        const { status } = req.body;
        if (!ObjectId.isValid(id)) {
            return res.status(400).send({ message: "Invalid product ID format" });
        }
        if (!status || typeof status !== "string") {
            return res.status(400).send({ message: "Valid status string is required" });
        }
        const normalizedStatus = status.trim().toLowerCase();
        const productObjectId = new ObjectId(id);

        const existingProduct = await productCollection.findOne({ _id: productObjectId });
        if (!existingProduct) {
            return res.status(404).send({ message: "Product not found" });
        }

        if (normalizedStatus === "active" && existingProduct.isExchange) {
            const firstVariant = Array.isArray(existingProduct.variants) ? existingProduct.variants[0] : null;
            const resalePrice = Number(firstVariant?.mrp) || Number(firstVariant?.retailPrice) || 0;
            if (resalePrice <= 0) {
                return res.status(400).send({
                    message: "Cannot activate trade-in device without a resale price. Please set Target Resale Price in All Exchange first."
                });
            }
        }

        const result = await productCollection.updateOne(
            { _id: productObjectId },
            { $set: { status: normalizedStatus, updatedAt: new Date() } }
        );

        if (existingProduct.isExchange) {
            await purchaseCollection.updateOne(
                {
                    isExchange: true,
                    $or: [{ productId: productObjectId }, { productId: id }]
                },
                {
                    $set: {
                        "exchangeDetails.isPendingRepair": normalizedStatus === "pending_repair",
                        updatedAt: new Date()
                    }
                }
            );
        }

        res.send({ success: true, matchedCount: result.matchedCount, modifiedCount: result.modifiedCount, status: normalizedStatus });
    } catch (err) {
        console.error("Error updating product status:", err);
        res.status(500).send({ message: "Failed to update product status" });
    }
};

const deleteProduct = async (req, res) => {
    const { productCollection, purchaseCollection, salesCollection } = getCollections();

    try {
        const { id } = req.params;
        if (!ObjectId.isValid(id)) {
            return res.status(400).send({ message: "Invalid product ID format" });
        }

        const productObjectId = new ObjectId(id);

        // 1. Check if product exists in any purchase
        const hasPurchases = await purchaseCollection.findOne({
            $or: [
                { productId: id },
                { productId: productObjectId },
                { "items.productId": id },
                { "items.productId": productObjectId }
            ]
        });

        // 2. Check if product exists in any sale
        const hasSales = await salesCollection.findOne({
            $or: [
                { "items.productId": id },
                { "items.productId": productObjectId }
            ]
        });

        if (hasPurchases || hasSales) {
            return res.status(400).send({
                message: "Cannot delete this product because it has purchase or sales history. Deactivate or archive it instead."
            });
        }

        // 3. Safe to delete only if no transaction history exists
        const result = await productCollection.deleteOne({ _id: productObjectId });
        res.send(result);
    } catch (error) {
        res.status(500).send({ message: "Failed to delete product", error: error.message });
    }
};

module.exports = {
    getProducts,
    getProductVariants,
    getPosProducts,
    getProductNamesAndIds,
    scanProductBarcode,
    getProductById,
    getProductCombinations,
    redirectProductCombinations,
    createProduct,
    updateProductStatus,
    deleteProduct
};
