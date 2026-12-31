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
                    { barcode: searchRegex },
                    { "variants.barcode": searchRegex },
                    { "variants.imeis.imei1": searchRegex },
                    { "variants.imeis.imei2": searchRegex },
                    { "variants.imeis": searchRegex }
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
                $lookup: {
                    from: "returns",
                    let: { prodIdStr: { $toString: "$_id" }, prodObjId: "$_id" },
                    pipeline: [
                        {
                            $match: {
                                status: { $in: ["pending_supplier_return", "sent_to_supplier", "damaged_loss"] },
                                $expr: {
                                    $or: [
                                        { $eq: ["$productIdStr", "$$prodIdStr"] },
                                        { $eq: ["$productId", "$$prodObjId"] }
                                    ]
                                }
                            }
                        },
                        { $sort: { createdAt: -1 } }
                    ],
                    as: "activeDamagedReturns"
                }
            },
            {
                $lookup: {
                    from: "purchases",
                    let: { prodIdStr: { $toString: "$_id" }, prodObjId: "$_id" },
                    pipeline: [
                        {
                            $match: {
                                warranty: { $gt: 0 },
                                $expr: {
                                    $or: [
                                        { $eq: ["$productId", "$$prodObjId"] },
                                        { $eq: ["$productId", "$$prodIdStr"] }
                                    ]
                                }
                            }
                        },
                        { $sort: { purchaseDate: -1, createdAt: -1 } },
                        { $limit: 1 },
                        { $project: { warranty: 1 } }
                    ],
                    as: "latestWarrantyPurchase"
                }
            },
            {
                $addFields: {
                    warranty: {
                        $cond: [
                            { $in: [{ $type: "$warranty" }, ["missing", "null"]] },
                            { $ifNull: [{ $arrayElemAt: ["$latestWarrantyPurchase.warranty", 0] }, 0] },
                            "$warranty"
                        ]
                    },
                    categoryName: {
                        $ifNull: [{ $arrayElemAt: ["$categoryDoc.name", 0] }, "Uncategorized"]
                    },
                    pendingSupplierReturnQty: {
                        $reduce: {
                            input: "$activeDamagedReturns",
                            initialValue: 0,
                            in: {
                                $cond: [
                                    { $eq: ["$$this.status", "pending_supplier_return"] },
                                    { $add: ["$$value", { $ifNull: ["$$this.pendingQuantity", "$$this.quantity"] }] },
                                    "$$value"
                                ]
                            }
                        }
                    },
                    sentToSupplierQty: {
                        $reduce: {
                            input: "$activeDamagedReturns",
                            initialValue: 0,
                            in: {
                                $cond: [
                                    { $eq: ["$$this.status", "sent_to_supplier"] },
                                    { $add: ["$$value", { $ifNull: ["$$this.pendingQuantity", "$$this.quantity"] }] },
                                    "$$value"
                                ]
                            }
                        }
                    },
                    damagedLossQty: {
                        $reduce: {
                            input: "$activeDamagedReturns",
                            initialValue: 0,
                            in: {
                                $cond: [
                                    { $eq: ["$$this.status", "damaged_loss"] },
                                    { $add: ["$$value", { $ifNull: ["$$this.quantity", 0] }] },
                                    "$$value"
                                ]
                            }
                        }
                    },
                    pendingSupplierReturns: {
                        $filter: {
                            input: "$activeDamagedReturns",
                            as: "dr",
                            cond: { $eq: ["$$dr.status", "pending_supplier_return"] }
                        }
                    },
                    sentSupplierReturns: {
                        $filter: {
                            input: "$activeDamagedReturns",
                            as: "dr",
                            cond: { $eq: ["$$dr.status", "sent_to_supplier"] }
                        }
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
                                variantId: { $ifNull: ["$$v.variantId", ""] },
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
                    activeDamagedReturns: 0,
                    latestWarrantyPurchase: 0,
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

        // Only expose products with healthy sellable stock > 0 in POS so damaged/0-stock items are hidden
        const posPipeline = [
            { $match: query },
            {
                $addFields: {
                    sellableStock: {
                        $cond: [
                            { $isArray: "$variants" },
                            {
                                $reduce: {
                                    input: "$variants",
                                    initialValue: 0,
                                    in: { $add: ["$$value", { $toDouble: { $ifNull: ["$$this.quantity", 0] } }] }
                                }
                            },
                            { $toDouble: { $ifNull: ["$quantity", 0] } }
                        ]
                    }
                }
            },
            { $match: { sellableStock: { $gt: 0 } } },
            {
                $facet: {
                    metadata: [{ $count: "total" }],
                    products: [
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
                                images: 0,
                                sellableStock: 0
                            }
                        }
                    ]
                }
            }
        ];

        const [posFacet] = await productCollection.aggregate(posPipeline).toArray();
        const totalProductCounts = posFacet?.metadata?.[0]?.total || 0;
        const products = posFacet?.products || [];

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
    const { productCollection, returnCollection, purchaseCollection } = getCollections();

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
            // Check if the scanned code is a damaged / pending-supplier-return / sent-to-supplier IMEI
            const damagedHit = await returnCollection.findOne({
                status: { $in: ["pending_supplier_return", "sent_to_supplier", "damaged_loss"] },
                $or: [
                    { "imeis.imei1": idRegex },
                    { "imeis.imei2": idRegex }
                ]
            });
            if (damagedHit) {
                const statusLabel = damagedHit.status === "pending_supplier_return"
                    ? "Damaged (Pending Supplier Return)"
                    : damagedHit.status === "sent_to_supplier"
                      ? "Sent to Supplier for Warranty"
                      : "Damaged (Non-Returnable)";
                return res.status(400).send({
                    message: `"${damagedHit.productName}" (${cleanBarcode}) is marked as ${statusLabel} and cannot be sold.`
                });
            }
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

        const batches = Array.isArray(variant.batches) ? variant.batches : [];
        let matchedScanBatch = null;
        if (selectedImeis.length > 0 && batches.length > 0) {
            const scannedLower = String(selectedImeis[0] || "").trim().toLowerCase();
            matchedScanBatch =
                batches.find(
                    (b) =>
                        (Number(b?.remainingQuantity) || 0) > 0 &&
                        Array.isArray(b.imeis) &&
                        b.imeis.some((im) => {
                            const im1 = typeof im === "object" && im !== null ? String(im.imei1 || im.imei || "").trim().toLowerCase() : String(im || "").trim().toLowerCase();
                            const im2 = typeof im === "object" && im !== null ? String(im.imei2 || "").trim().toLowerCase() : "";
                            return im1 === scannedLower || (im2 && im2 === scannedLower);
                        })
                ) ||
                batches.find(
                    (b) =>
                        Array.isArray(b.imeis) &&
                        b.imeis.some((im) => {
                            const im1 = typeof im === "object" && im !== null ? String(im.imei1 || im.imei || "").trim().toLowerCase() : String(im || "").trim().toLowerCase();
                            const im2 = typeof im === "object" && im !== null ? String(im.imei2 || "").trim().toLowerCase() : "";
                            return im1 === scannedLower || (im2 && im2 === scannedLower);
                        })
                ) ||
                null;
        }
        if (!matchedScanBatch && batches.length > 0) {
            matchedScanBatch = batches.find((b) => (Number(b?.remainingQuantity) || 0) > 0) || batches[0];
        }

        let resolvedWarranty = 0;
        if (matchedScanBatch && matchedScanBatch.warranty !== undefined && matchedScanBatch.warranty !== null) {
            resolvedWarranty = Math.max(0, Math.round(Number(matchedScanBatch.warranty) || 0));
        } else if (product.warranty !== undefined && product.warranty !== null) {
            resolvedWarranty = Math.max(0, Math.round(Number(product.warranty) || 0));
        } else {
            const prodIdStr = product._id ? product._id.toString() : "";
            const batchInv = matchedScanBatch?.invoiceNo ? String(matchedScanBatch.invoiceNo).trim() : "";
            let warrantyPurchase = null;
            if (batchInv) {
                warrantyPurchase = await purchaseCollection.findOne(
                    {
                        invoiceNo: batchInv,
                        $or: [{ productId: product._id }, ...(prodIdStr ? [{ productId: prodIdStr }] : [])]
                    },
                    { projection: { warranty: 1 } }
                );
            }
            if (!warrantyPurchase) {
                warrantyPurchase = await purchaseCollection.findOne(
                    {
                        warranty: { $gt: 0 },
                        $or: [{ productId: product._id }, ...(prodIdStr ? [{ productId: prodIdStr }] : [])]
                    },
                    { sort: { purchaseDate: -1, createdAt: -1 }, projection: { warranty: 1 } }
                );
            }
            if (warrantyPurchase && warrantyPurchase.warranty !== undefined && warrantyPurchase.warranty !== null) {
                resolvedWarranty = Math.max(0, Math.round(Number(warrantyPurchase.warranty) || 0));
            }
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
            warranty: resolvedWarranty
        };

        res.send(cartData);
    } catch (err) {
        console.error("Error scanning product barcode:", err);
        res.status(500).send({ message: "Failed to scan product barcode" });
    }
};

const getProductById = async (req, res) => {
    const { productCollection, returnCollection, purchaseCollection } = getCollections();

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
                                                            recQty: { $toDouble: { $ifNull: ["$$b.receivedQuantity", 0] } },
                                                            remQty: { $toDouble: { $ifNull: ["$$b.remainingQuantity", 0] } },
                                                            unitCost: { $toDouble: { $ifNull: ["$$b.purchasePrice", 0] } },
                                                            allocExtra: { $round: [{ $toDouble: { $ifNull: ["$$b.allocatedExtraCost", 0] } }, 0] },
                                                            remExtra: { $round: [{ $toDouble: { $ifNull: ["$$b.remainingExtraCost", 0] } }, 0] }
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
                                                            allocatedExtraCost: "$$allocExtra",
                                                            remainingExtraCost: "$$remExtra",
                                                            extraUnitCost: {
                                                                $cond: [
                                                                    { $gt: ["$$recQty", 0] },
                                                                    { $round: [{ $divide: ["$$allocExtra", "$$recQty"] }, 0] },
                                                                    0
                                                                ]
                                                            },
                                                            receivedQuantity: "$$recQty",
                                                            remainingQuantity: "$$remQty",
                                                            totalCostValue: {
                                                                $round: [
                                                                    { $add: [{ $multiply: ["$$remQty", "$$unitCost"] }, "$$remExtra"] },
                                                                    0
                                                                ]
                                                            },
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
                                                variantId: { $ifNull: ["$$v.variantId", ""] },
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
                                                        { $round: [{ $divide: ["$$varCostValue", "$$varQty"] }, 0] },
                                                        {
                                                            $cond: [
                                                                { $gt: [{ $size: "$$enrichedBatches" }, 0] },
                                                                {
                                                                    $add: [
                                                                        { $ifNull: [{ $arrayElemAt: ["$$enrichedBatches.purchasePrice", 0] }, 0] },
                                                                        { $ifNull: [{ $arrayElemAt: ["$$enrichedBatches.extraUnitCost", 0] }, 0] }
                                                                    ]
                                                                },
                                                                0
                                                            ]
                                                        }
                                                    ]
                                                },
                                                marginAmount: {
                                                    $cond: [
                                                        { $gt: ["$$varQty", 0] },
                                                        { $round: [{ $subtract: ["$$retPrice", { $divide: ["$$varCostValue", "$$varQty"] }] }, 0] },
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
                                                allocatedExtraCost: "$$batch.allocatedExtraCost",
                                                remainingExtraCost: "$$batch.remainingExtraCost",
                                                extraUnitCost: "$$batch.extraUnitCost",
                                                receivedQuantity: "$$batch.receivedQuantity",
                                                remainingQuantity: "$$batch.remainingQuantity",
                                                totalCostValue: "$$batch.totalCostValue",
                                                warranty: "$$batch.warranty",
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

        const [[result], productReturns, productPurchases] = await Promise.all([
            productCollection.aggregate(pipeline).toArray(),
            returnCollection
                .find({
                    $or: [{ productId: objectId }, { productIdStr: id }]
                })
                .sort({ createdAt: -1 })
                .toArray(),
            purchaseCollection
                .find(
                    { $or: [{ productId: objectId }, { productId: id }] },
                    { projection: { invoiceNo: 1, warranty: 1, purchaseDate: 1, createdAt: 1 } }
                )
                .sort({ purchaseDate: -1, createdAt: -1 })
                .toArray()
        ]);
        if (!result) {
            return res.status(404).send({ message: "Product not found" });
        }

        const purchaseWarrantyByInvoice = new Map();
        let latestPositivePurchaseWarranty = 0;
        for (const p of productPurchases) {
            const w = Math.max(0, Math.round(Number(p?.warranty) || 0));
            const invKey = String(p?.invoiceNo || "").trim().toLowerCase();
            if (invKey && !purchaseWarrantyByInvoice.has(invKey)) {
                purchaseWarrantyByInvoice.set(invKey, w);
            }
            if (latestPositivePurchaseWarranty === 0 && w > 0) {
                latestPositivePurchaseWarranty = w;
            }
        }

        if (Array.isArray(result.allBatches)) {
            result.allBatches = result.allBatches.map((b) => {
                if (b.warranty !== undefined && b.warranty !== null) return b;
                const invKey = String(b?.invoiceNo || "").trim().toLowerCase();
                const fallbackW = invKey && purchaseWarrantyByInvoice.has(invKey)
                    ? purchaseWarrantyByInvoice.get(invKey)
                    : 0;
                return { ...b, warranty: fallbackW };
            });
        }

        if (result.warranty === undefined || result.warranty === null) {
            result.warranty = latestPositivePurchaseWarranty;
        } else {
            result.warranty = Math.max(0, Math.round(Number(result.warranty) || 0));
        }

        // Compute return & damage summary + IMEI/Barcode-level tracking statuses
        let pendingSupplierReturnQty = 0;
        let sentToSupplierQty = 0;
        let damagedLossQty = 0;
        let settledSupplierQty = 0;
        let restockedQty = 0;
        const pendingSupplierReturns = [];
        const sentSupplierReturns = [];
        const damagedAndReturnedImeis = [];
        const barcodeReturnItems = [];

        for (const ret of productReturns) {
            const qty = Math.max(1, Number(ret.quantity) || 1);
            const pQty = Math.max(1, Number(ret.pendingQuantity ?? ret.quantity) || 1);
            if (ret.status === "pending_supplier_return") {
                pendingSupplierReturnQty += pQty;
                pendingSupplierReturns.push(ret);
            } else if (ret.status === "sent_to_supplier") {
                sentToSupplierQty += pQty;
                sentSupplierReturns.push(ret);
            } else if (ret.status === "damaged_loss") {
                damagedLossQty += qty;
            } else if (ret.status === "settled_with_supplier") {
                settledSupplierQty += qty;
            } else if (ret.status === "restocked") {
                restockedQty += qty;
            }

            if (ret.status !== "restocked") {
                const retImeis = Array.isArray(ret.imeis) ? ret.imeis : [];
                if (retImeis.length > 0) {
                    for (const im of retImeis) {
                        const im1 = typeof im === "object" ? (im.imei1 || im.imei || "") : String(im || "");
                        const im2 = typeof im === "object" ? (im.imei2 || "") : "";
                        if (!im1) continue;
                        damagedAndReturnedImeis.push({
                            imei1: im1,
                            imei2: im2,
                            variantTitle: ret.variantTitle || "Standard",
                            variantBarcode: ret.barcode || "",
                            status: ret.status,
                            supplierName: ret.supplierName || "",
                            supplierIdStr: ret.supplierIdStr || "",
                            returnNo: ret.returnNo,
                            returnRecordId: ret._id.toString(),
                            invoiceNo: ret.invoiceNo || "",
                            reason: ret.reason || "",
                            unitPurchasePrice: ret.unitPurchasePrice || ret.unitCostPrice || 0,
                            sendingCost: Number(ret.sendingCost) || 0,
                            supplierDispatch: ret.supplierDispatch || null,
                            supplierResolution: ret.supplierResolution || null,
                            returnRecord: ret
                        });
                    }
                } else {
                    barcodeReturnItems.push({
                        returnRecordId: ret._id.toString(),
                        returnNo: ret.returnNo,
                        variantId: ret.variantId || "",
                        variantTitle: ret.variantTitle || "Standard",
                        barcode: ret.barcode || "",
                        quantity: (ret.status === "pending_supplier_return" || ret.status === "sent_to_supplier") ? pQty : qty,
                        status: ret.status,
                        supplierName: ret.supplierName || "",
                        supplierIdStr: ret.supplierIdStr || "",
                        invoiceNo: ret.invoiceNo || "",
                        reason: ret.reason || "",
                        unitPurchasePrice: ret.unitPurchasePrice || ret.unitCostPrice || 0,
                        sendingCost: Number(ret.sendingCost) || 0,
                        supplierDispatch: ret.supplierDispatch || null,
                        returnDate: ret.returnDate,
                        supplierResolution: ret.supplierResolution || null,
                        returnRecord: ret
                    });
                }
            }
        }

        // Enrich each variant with its own pendingSupplierReturnQty, sentToSupplierQty, and damagedLossQty
        if (Array.isArray(result.variants)) {
            result.variants = result.variants.map((v) => {
                let vPending = 0;
                let vSent = 0;
                let vDamagedLoss = 0;
                const vPendingRecords = [];
                const vSentRecords = [];
                for (const ret of productReturns) {
                    if (
                        ret.status !== "pending_supplier_return" &&
                        ret.status !== "sent_to_supplier" &&
                        ret.status !== "damaged_loss"
                    ) continue;
                    const matchVar =
                        (ret.variantId && v.variantId && String(ret.variantId) === String(v.variantId)) ||
                        (ret.barcode && v.barcode && String(ret.barcode).toLowerCase() === String(v.barcode).toLowerCase()) ||
                        String(ret.variantTitle || "").toLowerCase() === String(v.title || "").toLowerCase() ||
                        result.variants.length === 1;
                    if (!matchVar) continue;
                    if (ret.status === "pending_supplier_return") {
                        vPending += Math.max(1, Number(ret.pendingQuantity ?? ret.quantity) || 1);
                        vPendingRecords.push(ret);
                    } else if (ret.status === "sent_to_supplier") {
                        vSent += Math.max(1, Number(ret.pendingQuantity ?? ret.quantity) || 1);
                        vSentRecords.push(ret);
                    } else if (ret.status === "damaged_loss") {
                        vDamagedLoss += Math.max(1, Number(ret.quantity) || 1);
                    }
                }
                return {
                    ...v,
                    pendingSupplierReturnQty: vPending,
                    sentToSupplierQty: vSent,
                    damagedLossQty: vDamagedLoss,
                    pendingSupplierReturns: vPendingRecords,
                    sentSupplierReturns: vSentRecords
                };
            });
        }

        result.pendingSupplierReturnQty = pendingSupplierReturnQty;
        result.sentToSupplierQty = sentToSupplierQty;
        result.damagedLossQty = damagedLossQty;
        result.settledSupplierQty = settledSupplierQty;
        result.pendingSupplierReturns = pendingSupplierReturns;
        result.sentSupplierReturns = sentSupplierReturns;
        result.returnRecords = productReturns;
        result.damagedAndReturnedImeis = damagedAndReturnedImeis;
        result.barcodeReturnItems = barcodeReturnItems;
        result.allImeisWithReturns = [
            ...(Array.isArray(result.allImeis) ? result.allImeis : []),
            ...damagedAndReturnedImeis
        ];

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
            // Check if the scanned code is a damaged / pending-supplier-return / sent-to-supplier IMEI
            const damagedHit = await returnCollection.findOne({
                status: { $in: ["pending_supplier_return", "sent_to_supplier", "damaged_loss"] },
                $or: [
                    { "imeis.imei1": idRegex },
                    { "imeis.imei2": idRegex }
                ]
            });
            if (damagedHit) {
                const statusLabel = damagedHit.status === "pending_supplier_return"
                    ? "Damaged (Pending Supplier Return)"
                    : damagedHit.status === "sent_to_supplier"
                      ? "Sent to Supplier for Warranty"
                      : "Damaged (Non-Returnable)";
                return res.status(400).send({
                    message: `"${damagedHit.productName}" (${cleanBarcode}) is marked as ${statusLabel} and cannot be sold.`
                });
            }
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
                    message: "Cannot activate exchange device without a resale price. Please set Target Resale Price in All Exchange first."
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

 const updateProduct = async (req, res) => {
    const { productCollection, purchaseCollection, salesCollection } = getCollections();

    try {
        const { id } = req.params;
        if (!ObjectId.isValid(id)) {
            return res.status(400).send({ message: "Invalid product ID format" });
        }

        const productObjectId = new ObjectId(id);
        const existingProduct = await productCollection.findOne({ _id: productObjectId });
        if (!existingProduct) {
            return res.status(404).send({ message: "Product not found" });
        }

        if (existingProduct.isExchange === true) {
            return res.status(400).send({
                message: "Exchange products cannot be updated via PATCH /products/:id. Use PATCH /exchanges/:id or PUT /exchanges/:id/full instead."
            });
        }

        const data = req.body || {};
        if (data.isExchange === true) {
            return res.status(400).send({
                message: "Cannot convert a catalog product into an exchange product via PATCH /products/:id."
            });
        }

        const calcTotalProductStock = (variants) =>
            (Array.isArray(variants) ? variants : []).reduce((sum, v) => sum + (Number(v.quantity) || 0), 0);

        const variantHasInventory = (v) => {
            if ((Number(v?.quantity) || 0) > 0) return true;
            if (Array.isArray(v?.batches) && v.batches.length > 0) return true;
            if (Array.isArray(v?.imeis) && v.imeis.length > 0) return true;
            return false;
        };

        const productHasActiveImeis = (variants) => {
            for (const v of Array.isArray(variants) ? variants : []) {
                if (Array.isArray(v?.imeis) && v.imeis.length > 0) return true;
                if (Array.isArray(v?.batches)) {
                    for (const b of v.batches) {
                        if (Array.isArray(b?.imeis) && b.imeis.length > 0) return true;
                    }
                }
            }
            return false;
        };

        const normalizeVariantAttributes = (rawAttrs) => {
            if (!Array.isArray(rawAttrs) || rawAttrs.length === 0) {
                return { error: "Variable product requires at least one variant attribute." };
            }
            const seenNames = new Set();
            const attributes = [];
            const types = [];

            for (let i = 0; i < rawAttrs.length; i++) {
                const attr = rawAttrs[i];
                const trimmedName = typeof attr?.name === "string" ? attr.name.trim() : "";
                if (!trimmedName) {
                    return { error: `Variant attribute name cannot be empty (Attribute #${i + 1}).` };
                }
                const lowerName = trimmedName.toLowerCase();
                if (seenNames.has(lowerName)) {
                    return { error: `Duplicate variant attribute name "${trimmedName}".` };
                }
                seenNames.add(lowerName);

                const rawValues = Array.isArray(attr?.values)
                    ? attr.values
                    : (Array.isArray(attr?.value) ? attr.value : []);
                const seenVals = new Set();
                const cleanValues = [];
                for (const val of rawValues) {
                    const trimmedVal = String(val ?? "").trim();
                    if (!trimmedVal) continue;
                    const lowerVal = trimmedVal.toLowerCase();
                    if (!seenVals.has(lowerVal)) {
                        seenVals.add(lowerVal);
                        cleanValues.push(trimmedVal);
                    }
                }
                if (cleanValues.length === 0) {
                    return { error: `Please provide at least one value for variant attribute "${trimmedName}".` };
                }
                attributes.push({ name: trimmedName, values: cleanValues });
                types.push(trimmedName);
            }

            return { attributes, types };
        };

        const updatedFields = {};
        const existingVariants = Array.isArray(existingProduct.variants) ? existingProduct.variants : [];

        // 1. General Catalog Fields
        if (data.name !== undefined) {
            const trimmedName = typeof data.name === "string" ? data.name.trim() : "";
            if (!trimmedName) {
                return res.status(400).send({ message: "Product name cannot be empty" });
            }
            updatedFields.name = trimmedName;
        }

        if (data.category !== undefined) {
            if (data.category === null || (typeof data.category === "string" && !data.category.trim())) {
                return res.status(400).send({ message: "Product category cannot be empty" });
            }
            updatedFields.category = typeof data.category === "string" ? data.category.trim() : data.category;
        }

        if (data.brand !== undefined) {
            updatedFields.brand = typeof data.brand === "string" ? data.brand.trim() : data.brand;
        }

        if (data.model !== undefined) {
            updatedFields.model = typeof data.model === "string" ? data.model.trim() : data.model;
        }

        if (data.description !== undefined) {
            updatedFields.description = typeof data.description === "string" ? data.description.trim() : data.description;
        }

        if (data.notes !== undefined) {
            updatedFields.notes = typeof data.notes === "string" ? data.notes.trim() : data.notes;
        }

        if (data.status !== undefined) {
            const normalizedStatus = typeof data.status === "string" ? data.status.trim().toLowerCase() : "";
            if (normalizedStatus !== "active" && normalizedStatus !== "inactive") {
                return res.status(400).send({ message: 'Status must be "active" or "inactive"' });
            }
            updatedFields.status = normalizedStatus;
        }

        if (data.warranty !== undefined) {
            if (data.warranty === "" || data.warranty === null) {
                updatedFields.warranty = 0;
            } else {
                const parsedWarranty = Number(data.warranty);
                if (!Number.isFinite(parsedWarranty) || parsedWarranty < 0) {
                    return res.status(400).send({ message: "Warranty must be a non-negative number" });
                }
                updatedFields.warranty = parsedWarranty;
            }
        }

        if (data.hasImei !== undefined) {
            const nextHasImei = Boolean(data.hasImei);
            if (nextHasImei === false && productHasActiveImeis(existingVariants)) {
                return res.status(400).send({
                    message: "Cannot disable IMEI tracking while this product has active IMEI units in stock."
                });
            }
            updatedFields.hasImei = nextHasImei;
        }

        if (data.images !== undefined) {
            if (!Array.isArray(data.images)) {
                return res.status(400).send({ message: "Images must be an array" });
            }
            const normalizedImages = data.images
                .map((img) => {
                    if (typeof img === "string") {
                        const trimmed = img.trim();
                        return trimmed ? { url: trimmed } : null;
                    }
                    if (img && typeof img === "object" && typeof img.url === "string") {
                        const trimmed = img.url.trim();
                        return trimmed ? { ...img, url: trimmed } : null;
                    }
                    return null;
                })
                .filter(Boolean);
            updatedFields.images = normalizedImages;
            updatedFields.image = normalizedImages[0]?.url || "";
        }

        // 2. productType, variantAttributes & variantTypes
        const existingProductType = existingProduct.productType === "variable" ? "variable" : "simple";
        let normalizedProductType = existingProductType;
        if (data.productType !== undefined) {
            normalizedProductType = typeof data.productType === "string" ? data.productType.trim().toLowerCase() : "";
            if (normalizedProductType !== "simple" && normalizedProductType !== "variable") {
                return res.status(400).send({ message: 'productType must be "simple" or "variable"' });
            }
        }

        const effectiveProductType = data.productType !== undefined ? normalizedProductType : existingProductType;
        const productTypeChanged = effectiveProductType !== existingProductType;

        if (productTypeChanged) {
            const hasStockOrBatches = existingVariants.some(variantHasInventory);
            const [hasPurchases, hasSales] = await Promise.all([
                purchaseCollection.findOne({ $or: [{ productId: id }, { productId: productObjectId }] }),
                salesCollection.findOne({ $or: [{ "items.productId": id }, { "items.productId": productObjectId }] })
            ]);
            if (hasStockOrBatches || hasPurchases || hasSales) {
                return res.status(400).send({
                    message: "Cannot change productType because this product already has stock, purchase, or sales history."
                });
            }
            updatedFields.productType = effectiveProductType;
        }

        if (effectiveProductType === "variable") {
            if (data.variantAttributes !== undefined || productTypeChanged) {
                const sourceAttrs = data.variantAttributes !== undefined
                    ? data.variantAttributes
                    : existingProduct.variantAttributes;
                const normalized = normalizeVariantAttributes(sourceAttrs);
                if (normalized.error) {
                    return res.status(400).send({ message: normalized.error });
                }
                updatedFields.variantAttributes = normalized.attributes;
                updatedFields.variantTypes = normalized.types;
            } else if (data.variantTypes !== undefined) {
                updatedFields.variantTypes = Array.isArray(data.variantTypes)
                    ? data.variantTypes.map((t) => String(t ?? "").trim()).filter(Boolean)
                    : [];
            }

            if (productTypeChanged && data.variants === undefined) {
                updatedFields.variants = [];
                updatedFields.quantity = 0;
            }
        } else {
            if (productTypeChanged || data.variantAttributes !== undefined || data.variantTypes !== undefined) {
                updatedFields.variantTypes = [];
                updatedFields.variantAttributes = [];
            }
            if (productTypeChanged && data.variants === undefined) {
                const standardVariantId = await generateVariantId();
                updatedFields.variants = [
                    {
                        variantId: standardVariantId,
                        title: "Standard",
                        combination: [],
                        attributes: [],
                        barcode: "",
                        retailPrice: 0,
                        mrp: 0,
                        quantity: 0,
                        batches: [],
                        imeis: [],
                        createdAt: new Date(),
                        updatedAt: new Date()
                    }
                ];
                updatedFields.quantity = 0;
            }
        }

        // 3. Safe variants update (preserves stock, batches, IMEIs, and variantIds)
        if (data.variants !== undefined) {
            if (!Array.isArray(data.variants)) {
                return res.status(400).send({ message: "Variants must be an array" });
            }

            const matchedExistingIndices = new Set();
            const assignedVariantIds = new Set(
                existingVariants.map((v) => v.variantId).filter(Boolean)
            );
            const seenIncomingIds = new Set();
            const now = new Date();

            const findMatchingExistingIndex = (incoming) => {
                if (effectiveProductType === "simple" && existingVariants.length === 1 && !matchedExistingIndices.has(0)) {
                    return 0;
                }
                const inId = (incoming?.variantId || "").trim();
                if (inId) {
                    const idx = existingVariants.findIndex(
                        (ev, i) => !matchedExistingIndices.has(i) && (ev.variantId || "").trim() === inId
                    );
                    if (idx !== -1) return idx;
                }
                const inTitle = (incoming?.title || "").trim().toLowerCase();
                if (inTitle) {
                    const idx = existingVariants.findIndex(
                        (ev, i) => !matchedExistingIndices.has(i) && (ev.title || "").trim().toLowerCase() === inTitle
                    );
                    if (idx !== -1) return idx;
                }
                const inBarcode = (incoming?.barcode || "").trim().toLowerCase();
                if (inBarcode) {
                    const idx = existingVariants.findIndex(
                        (ev, i) => !matchedExistingIndices.has(i) && (ev.barcode || "").trim().toLowerCase() === inBarcode
                    );
                    if (idx !== -1) return idx;
                }
                return -1;
            };

            const nextVariants = [];
            for (const incoming of data.variants) {
                if (!incoming || typeof incoming !== "object") {
                    return res.status(400).send({ message: "Each variant entry must be an object" });
                }

                // Validate numeric pricing fields if provided
                let parsedRetailPrice;
                if (incoming.retailPrice !== undefined && incoming.retailPrice !== "") {
                    parsedRetailPrice = Number(incoming.retailPrice);
                    if (!Number.isFinite(parsedRetailPrice) || parsedRetailPrice < 0) {
                        return res.status(400).send({
                            message: `Invalid retailPrice for variant "${incoming.title || incoming.variantId || "variant"}"`
                        });
                    }
                }

                let parsedMrp;
                if (incoming.mrp !== undefined && incoming.mrp !== "") {
                    parsedMrp = Number(incoming.mrp);
                    if (!Number.isFinite(parsedMrp) || parsedMrp < 0) {
                        return res.status(400).send({
                            message: `Invalid mrp for variant "${incoming.title || incoming.variantId || "variant"}"`
                        });
                    }
                }

                const matchIdx = findMatchingExistingIndex(incoming);
                if (matchIdx !== -1) {
                    matchedExistingIndices.add(matchIdx);
                    const ev = existingVariants[matchIdx];
                    const resolvedVariantId = ev.variantId || await generateVariantId(assignedVariantIds);
                    assignedVariantIds.add(resolvedVariantId);
                    seenIncomingIds.add(resolvedVariantId);

                    nextVariants.push({
                        ...ev,
                        variantId: resolvedVariantId,
                        title: incoming.title !== undefined
                            ? (typeof incoming.title === "string" ? incoming.title.trim() : incoming.title)
                            : ev.title,
                        combination: incoming.combination !== undefined
                            ? (Array.isArray(incoming.combination) ? incoming.combination : [])
                            : (Array.isArray(ev.combination) ? ev.combination : []),
                        attributes: incoming.attributes !== undefined
                            ? (Array.isArray(incoming.attributes) ? incoming.attributes : [])
                            : (Array.isArray(ev.attributes) ? ev.attributes : []),
                        barcode: incoming.barcode !== undefined
                            ? (typeof incoming.barcode === "string" ? incoming.barcode.trim() : String(incoming.barcode ?? ""))
                            : (ev.barcode || ""),
                        retailPrice: parsedRetailPrice !== undefined ? parsedRetailPrice : (Number(ev.retailPrice) || 0),
                        mrp: parsedMrp !== undefined ? parsedMrp : (Number(ev.mrp) || 0),
                        quantity: Number(ev.quantity) || 0,
                        batches: Array.isArray(ev.batches) ? ev.batches : [],
                        imeis: Array.isArray(ev.imeis) ? ev.imeis : [],
                        createdAt: ev.createdAt || now,
                        updatedAt: now
                    });
                } else {
                    const providedId = typeof incoming.variantId === "string" ? incoming.variantId.trim() : "";
                    if (providedId && seenIncomingIds.has(providedId)) {
                        return res.status(400).send({ message: `Duplicate variantId "${providedId}" in variants payload` });
                    }
                    const newVariantId = providedId || await generateVariantId(assignedVariantIds);
                    assignedVariantIds.add(newVariantId);
                    seenIncomingIds.add(newVariantId);

                    nextVariants.push({
                        variantId: newVariantId,
                        title: typeof incoming.title === "string"
                            ? incoming.title.trim()
                            : (effectiveProductType === "simple" ? "Standard" : ""),
                        combination: Array.isArray(incoming.combination) ? incoming.combination : [],
                        attributes: Array.isArray(incoming.attributes) ? incoming.attributes : [],
                        barcode: typeof incoming.barcode === "string" ? incoming.barcode.trim() : String(incoming.barcode ?? ""),
                        retailPrice: parsedRetailPrice !== undefined ? parsedRetailPrice : 0,
                        mrp: parsedMrp !== undefined ? parsedMrp : 0,
                        quantity: 0,
                        batches: [],
                        imeis: [],
                        createdAt: now,
                        updatedAt: now
                    });
                }
            }

            // Guard against removing variants that still have inventory/batch/IMEI history
            for (let i = 0; i < existingVariants.length; i++) {
                if (matchedExistingIndices.has(i)) continue;
                const removedVar = existingVariants[i];
                if (variantHasInventory(removedVar)) {
                    return res.status(400).send({
                        message: `Cannot remove variant "${removedVar.title || removedVar.variantId || "variant"}" because it has existing stock or batch history.`
                    });
                }
            }

            updatedFields.variants = nextVariants;
            updatedFields.quantity = calcTotalProductStock(nextVariants);
        }

        // 4. Persist, Sync Cross-Collection Name & Respond
        updatedFields.updatedAt = new Date();
        await productCollection.updateOne(
            { _id: productObjectId },
            { $set: updatedFields }
        );

        if (updatedFields.name && existingProduct.name && existingProduct.name !== updatedFields.name) {
            await purchaseCollection.updateMany(
                {
                    isExchange: { $ne: true },
                    $or: [{ productId: id }, { productId: productObjectId }]
                },
                { $set: { productName: updatedFields.name } }
            ).catch(err => console.error("Error syncing purchase productName references:", err));
        }

        const updatedProduct = await productCollection.findOne({ _id: productObjectId });
        res.send({
            success: true,
            message: "Product updated successfully",
            product: updatedProduct
        });
    } catch (err) {
        if (err && err.code === 11000) {
            return res.status(409).send({ message: "Duplicate variantId detected" });
        }
        console.error("Error updating product:", err);
        res.status(500).send({ message: "Failed to update product", error: err.message });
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
    updateProduct,
    deleteProduct
};
