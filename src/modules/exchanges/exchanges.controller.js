const { ObjectId } = require('mongodb');
const crypto = require('crypto');
const { getCollections } = require('../../config/db');
const { generateVariantId } = require('../../utils/idGenerators');
const { deductBatchCost, getBatchFallbackUnitCost } = require('../../utils/batchCost');
const { buildDhakaDateRange } = require('../../utils/dateRange');

// Shared exchange base matcher & enrichment pipeline (joins linked outbound sale & live inbound product)
const baseExchangeMatch = {
    $or: [
        { isExchange: true },
        { purchaseType: "exchange" }
    ]
};

const toSafeNumber = (expr) => ({
    $convert: { input: expr, to: "double", onError: 0, onNull: 0 }
});

const safeArray = (expr) => ({
    $cond: [{ $isArray: expr }, expr, []]
});

const safeFirstString = (arrExpr) => ({
    $cond: [
        { $isArray: arrExpr },
        { $ifNull: [{ $arrayElemAt: [arrExpr, 0] }, ""] },
        ""
    ]
});

const roundMoney = (val) => Math.round((Number(val) || 0) * 100) / 100;

function extractProductImage(doc) {
    if (!doc) return "";
    if (typeof doc.image === "string" && doc.image.trim()) return doc.image.trim();
    if (Array.isArray(doc.images) && doc.images.length > 0) {
        const first = doc.images[0];
        if (typeof first === "string" && first.trim()) return first.trim();
        if (typeof first === "object" && first !== null && typeof first.url === "string" && first.url.trim()) {
            return first.url.trim();
        }
    }
    return "";
}

async function resolveExchangeRepairAddon(purchaseCollection, storeProduct) {
    if (!storeProduct?.isExchange || !storeProduct?.exchangeNo) return 0;
    const exDoc = await purchaseCollection.findOne(
        { exchangeNo: storeProduct.exchangeNo },
        { projection: { extraCost: 1, "exchangeDetails.repairCost": 1 } }
    );
    return Math.max(0, Number(exDoc?.extraCost ?? exDoc?.exchangeDetails?.repairCost ?? 0) || 0);
}

function resolveStoreVariantIndex(storeProduct, { variantId = "", barcode = "", variantTitle = "" } = {}) {
    if (!storeProduct || !Array.isArray(storeProduct.variants)) return -1;
    const tVarId = String(variantId || "").trim();
    const tBarcode = String(barcode || "").trim();
    const tVarTitle = String(variantTitle || "").trim();

    if (tVarId) {
        const idx = storeProduct.variants.findIndex((v) => String(v.variantId || "").trim() === tVarId);
        if (idx !== -1) return idx;
    }
    if (tBarcode) {
        const idx = storeProduct.variants.findIndex((v) => String(v.barcode || "").trim() === tBarcode);
        if (idx !== -1) return idx;
    }
    if (tVarTitle) {
        const idx = storeProduct.variants.findIndex((v) => String(v.title || "").trim() === tVarTitle);
        if (idx !== -1) return idx;
    }
    if (storeProduct.variants.length === 1) {
        return 0;
    }
    return -1;
}

async function resolveStoreUnitFallbackCost(purchaseCollection, storeProduct, variantIdx, imeiStr, getImeiVal) {
    const v = storeProduct?.variants?.[variantIdx];
    if (!v) return 0;
    const batches = Array.isArray(v.batches) ? v.batches : [];
    let baseCost = 0;

    if (imeiStr) {
        const matchedBatch = batches.find(
            (b) =>
                (Number(b.purchasePrice) || 0) > 0 &&
                Array.isArray(b.imeis) &&
                b.imeis.some((im) => getImeiVal(im) === imeiStr)
        );
        if (matchedBatch) {
            baseCost = getBatchFallbackUnitCost(matchedBatch);
        }
    }

    if (baseCost <= 0) {
        const firstPositiveBatch = batches.find((b) => (Number(b.purchasePrice) || 0) > 0);
        baseCost = firstPositiveBatch
            ? getBatchFallbackUnitCost(firstPositiveBatch)
            : Math.round(Number(v.purchasePrice ?? 0) || 0);
    }

    const repairAddon = await resolveExchangeRepairAddon(purchaseCollection, storeProduct);
    return Math.round(baseCost + repairAddon);
}

async function findActiveInboundResale(salesCollection, inboundProductId) {
    if (!inboundProductId) return null;
    const idStr = inboundProductId.toString();
    const candidates = await salesCollection
        .find(
            {
                orderStatus: { $nin: ["returned", "cancelled"] },
                returnStatus: { $ne: "full" },
                "items.productId": { $in: [inboundProductId, idStr] }
            },
            { projection: { _id: 1, invoiceNo: 1, items: 1 } }
        )
        .toArray();

    for (const sale of candidates) {
        const items = Array.isArray(sale.items) ? sale.items : [];
        const hasActiveItem = items.some((item) => {
            if (String(item?.productId || "") !== idStr) return false;
            if (item?.returnStatus === "full") return false;
            const origQty = Math.max(1, Number(item?.quantity) || 1);
            const retQty = Math.max(0, Number(item?.returnedQuantity) || 0);
            return retQty < origQty;
        });
        if (hasActiveItem) return sale;
    }
    return null;
}

const VALID_EXCHANGE_CASH_METHODS = ["Cash", "bKash", "Nagad", "Card", "Bank Transfer", "Others"];

function reconcileSubmittedSettlements(existingList, submittedList, label = "installment") {
    if (!Array.isArray(submittedList)) {
        return { ok: true, items: existingList, changed: false };
    }

    const existingMap = new Map();
    existingList.forEach((entry, idx) => {
        const key = String(entry?.paymentId || `idx-${idx}`).trim();
        existingMap.set(key, entry);
    });

    const seenIds = new Set();
    const updatedItems = [];

    for (const item of submittedList) {
        const key = String(item?.paymentId || "").trim();
        if (!key || !existingMap.has(key)) {
            return { ok: false, message: `Unknown or invalid ${label} ID "${key || "(empty)"}".` };
        }
        if (seenIds.has(key)) {
            return { ok: false, message: `Duplicate ${label} ID "${key}".` };
        }
        seenIds.add(key);

        const method = String(item?.method || "").trim();
        if (!VALID_EXCHANGE_CASH_METHODS.includes(method)) {
            return { ok: false, message: `Invalid payment method "${method}" for ${label} ${key}.` };
        }

        const amount = roundMoney(Number(item?.amount));
        if (!Number.isFinite(amount) || amount <= 0) {
            return { ok: false, message: `Amount must be greater than 0 for ${label} ${key}.` };
        }

        const orig = existingMap.get(key);
        updatedItems.push({
            ...orig,
            method,
            amount
        });
    }

    const changed =
        updatedItems.length !== existingList.length ||
        updatedItems.some((item, idx) => {
            const orig = existingList[idx];
            return (
                String(item?.paymentId || "") !== String(orig?.paymentId || "") ||
                item.method !== orig?.method ||
                roundMoney(item.amount) !== roundMoney(orig?.amount)
            );
        });

    return { ok: true, items: updatedItems, changed };
}

function validateVariantSpecsInput(variantSpecs) {
    if (!Array.isArray(variantSpecs)) return null;
    const seen = new Set();
    for (const raw of variantSpecs) {
        const name = String(raw?.name || "").trim();
        const value = String(raw?.value || "").trim();
        if (value && !name) {
            return "Variant attribute name cannot be empty when a value is provided.";
        }
        if (name && value) {
            const key = name.toLowerCase();
            if (seen.has(key)) {
                return `Duplicate variant attribute "${name}".`;
            }
            seen.add(key);
        }
    }
    return null;
}

function normalizeExchangeVariantSpecs(data) {
    if (Array.isArray(data?.variantSpecs)) {
        const seen = new Set();
        const active = [];
        for (const raw of data.variantSpecs) {
            const name = String(raw?.name || "").trim();
            const value = String(raw?.value || "").trim();
            if (!name || !value) continue;
            const key = name.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            active.push({ name, value });
        }

        const combination = active.map((s) => s.value);
        const attributes = active.map((s) => ({ name: s.name, value: s.value }));
        const variantTypes = active.map((s) => s.name);
        const variantAttributes = active.map((s) => ({ name: s.name, values: [s.value] }));
        const fallbackTitle = String(data?.variant || "").trim();

        return {
            hasStructuredSpecs: true,
            attributes,
            combination,
            variantTypes,
            variantAttributes,
            title: combination.length > 0 ? combination.join(" / ") : (fallbackTitle || "Standard"),
            productType: active.length > 0 ? "variant" : "simple"
        };
    }

    return {
        hasStructuredSpecs: false,
        attributes: [],
        combination: [],
        variantTypes: [],
        variantAttributes: [],
        title: String(data?.variant || "").trim() || "Standard",
        productType: "simple"
    };
}

function buildExchangeEnrichmentStages({ includeFullRelations = false } = {}) {
    return [
        // 1. Lookup linked outbound sale (Options 1, 2, 3)
        {
            $lookup: {
                from: "sales",
                let: {
                    exId: "$_id",
                    exIdStr: { $toString: "$_id" },
                    exNo: { $ifNull: ["$exchangeNo", ""] }
                },
                pipeline: [
                    {
                        $match: {
                            $expr: {
                                $or: [
                                    { $eq: ["$exchangeId", "$$exId"] },
                                    { $eq: ["$exchangeId", "$$exIdStr"] },
                                    {
                                        $and: [
                                            { $ne: ["$$exNo", ""] },
                                            { $eq: ["$exchangeNo", "$$exNo"] }
                                        ]
                                    }
                                ]
                            }
                        }
                    },
                    { $limit: 1 },
                    ...(includeFullRelations ? [] : [{
                        $project: {
                            _id: 1,
                            invoiceNo: 1,
                            items: 1,
                            subtotal: 1,
                            discountType: 1,
                            discountValue: 1,
                            discountAmount: 1,
                            totalPayable: 1,
                            exchangeCredit: 1,
                            cashPaid: 1,
                            shopPayout: 1,
                            paymentMethod: 1,
                            payments: 1,
                            paidAmount: 1,
                            dueAmount: 1,
                            paymentStatus: 1,
                            orderStatus: 1,
                            returnStatus: 1,
                            refundAmount: 1,
                            saleDate: 1,
                            createdAt: 1
                        }
                    }])
                ],
                as: "_linkedSaleDocs"
            }
        },
        // 2. Lookup live inbound exchange product (for current status, stock, brand, model, thumbnail)
        {
            $lookup: {
                from: "products",
                let: {
                    pId: { $ifNull: ["$productId", null] },
                    pIdStr: {
                        $convert: { input: "$productId", to: "string", onError: "", onNull: "" }
                    }
                },
                pipeline: [
                    {
                        $match: {
                            $expr: {
                                $and: [
                                    { $ne: ["$$pId", null] },
                                    {
                                        $or: [
                                            { $eq: ["$_id", "$$pId"] },
                                            {
                                                $and: [
                                                    { $ne: ["$$pIdStr", ""] },
                                                    { $eq: [{ $toString: "$_id" }, "$$pIdStr"] }
                                                ]
                                            }
                                        ]
                                    }
                                ]
                            }
                        }
                    },
                    { $limit: 1 },
                    ...(includeFullRelations ? [
                        {
                            $lookup: {
                                from: "categories",
                                let: {
                                    catId: { $ifNull: ["$category", null] },
                                    catIdStr: {
                                        $convert: { input: "$category", to: "string", onError: "", onNull: "" }
                                    }
                                },
                                pipeline: [
                                    {
                                        $match: {
                                            $expr: {
                                                $and: [
                                                    { $ne: ["$$catId", null] },
                                                    {
                                                        $or: [
                                                            { $eq: ["$_id", "$$catId"] },
                                                            {
                                                                $and: [
                                                                    { $ne: ["$$catIdStr", ""] },
                                                                    { $eq: [{ $toString: "$_id" }, "$$catIdStr"] }
                                                                ]
                                                            },
                                                            { $eq: ["$name", "$$catId"] }
                                                        ]
                                                    }
                                                ]
                                            }
                                        }
                                    },
                                    { $limit: 1 },
                                    { $project: { _id: 1, name: 1 } }
                                ],
                                as: "_catDocs"
                            }
                        },
                        {
                            $addFields: {
                                categoryName: { $ifNull: [{ $arrayElemAt: ["$_catDocs.name", 0] }, "Uncategorized"] }
                            }
                        },
                        { $project: { _catDocs: 0 } }
                    ] : [{
                        $project: {
                            _id: 1,
                            name: 1,
                            brand: 1,
                            model: 1,
                            category: 1,
                            status: 1,
                            quantity: 1,
                            image: 1,
                            images: 1,
                            variants: {
                                $map: {
                                    input: safeArray("$variants"),
                                    as: "v",
                                    in: {
                                        variantId: "$$v.variantId",
                                        title: "$$v.title",
                                        combination: "$$v.combination",
                                        attributes: "$$v.attributes",
                                        barcode: "$$v.barcode",
                                        purchasePrice: "$$v.purchasePrice",
                                        retailPrice: "$$v.retailPrice",
                                        mrp: "$$v.mrp",
                                        quantity: "$$v.quantity",
                                        batteryHealth: "$$v.batteryHealth",
                                        physicalGrade: "$$v.physicalGrade"
                                    }
                                }
                            }
                        }
                    }])
                ],
                as: "_inboundProductDocs"
            }
        },
        // 3. Unpack joined documents & primary entries
        {
            $addFields: {
                _sale: { $arrayElemAt: ["$_linkedSaleDocs", 0] },
                _inboundProd: { $arrayElemAt: ["$_inboundProductDocs", 0] },
                _firstVariant: { $arrayElemAt: [safeArray("$variants"), 0] },
                _targetProd: { $ifNull: ["$exchangeDetails.targetProduct", null] },
                _settlement: { $ifNull: ["$exchangeDetails.settlementSummary", null] }
            }
        },
        {
            $addFields: {
                _firstProdVariant: { $arrayElemAt: [safeArray("$_inboundProd.variants"), 0] },
                _firstImei: { $arrayElemAt: [safeArray("$_firstVariant.imeis"), 0] },
                _saleFirstItem: { $arrayElemAt: [safeArray("$_sale.items"), 0] },
                _inboundStock: {
                    $cond: [
                        { $ne: [{ $ifNull: ["$_inboundProd", null] }, null] },
                        {
                            $cond: [
                                { $gt: [{ $size: safeArray("$_inboundProd.variants") }, 0] },
                                {
                                    $reduce: {
                                        input: safeArray("$_inboundProd.variants"),
                                        initialValue: 0,
                                        in: { $add: ["$$value", toSafeNumber("$$this.quantity")] }
                                    }
                                },
                                toSafeNumber("$_inboundProd.quantity")
                            ]
                        },
                        0
                    ]
                }
            }
        },
        // 4. Normalize Customer KYC, Inbound Phone, Outbound Store Device, & Financials
        {
            $addFields: {
                customerName: {
                    $ifNull: [
                        "$supplier.name",
                        {
                            $ifNull: [
                                "$supplierName",
                                {
                                    $cond: [
                                        { $eq: [{ $type: "$supplier" }, "string"] },
                                        "$supplier",
                                        "Walk-In Customer"
                                    ]
                                }
                            ]
                        }
                    ]
                },
                customer: {
                    name: {
                        $ifNull: [
                            "$supplier.name",
                            {
                                $ifNull: [
                                    "$supplierName",
                                    {
                                        $cond: [
                                            { $eq: [{ $type: "$supplier" }, "string"] },
                                            "$supplier",
                                            "Walk-In Customer"
                                        ]
                                    }
                                ]
                            }
                        ]
                    },
                    phone: { $ifNull: ["$supplier.phone", ""] },
                    address: { $ifNull: ["$supplier.address", ""] },
                    nid: { $ifNull: ["$supplier.nid", ""] }
                },

                productBrand: { $ifNull: ["$_inboundProd.brand", ""] },
                productModel: { $ifNull: ["$_inboundProd.model", ""] },
                productCategory: { $ifNull: ["$_inboundProd.category", null] },
                ...(includeFullRelations ? {
                    productCategoryName: { $ifNull: ["$_inboundProd.categoryName", "Uncategorized"] }
                } : {}),
                productThumbnail: {
                    $ifNull: [
                        {
                            $arrayElemAt: [
                                {
                                    $filter: {
                                        input: [
                                            { $ifNull: ["$_inboundProd.image", ""] },
                                            safeFirstString("$_inboundProd.images.url"),
                                            safeFirstString("$_inboundProd.images"),
                                            safeFirstString("$exchangeDetails.phonePhotos.url")
                                        ],
                                        as: "u",
                                        cond: { $and: [{ $eq: [{ $type: "$$u" }, "string"] }, { $ne: ["$$u", ""] }] }
                                    }
                                },
                                0
                            ]
                        },
                        ""
                    ]
                },
                inboundVariantId: { $ifNull: ["$_firstVariant.variantId", ""] },
                inboundVariantTitle: { $ifNull: ["$_firstVariant.title", "Standard"] },
                inboundVariantCombination: safeArray("$_firstVariant.combination"),
                inboundVariantAttributes: safeArray("$_firstVariant.attributes"),
                inboundBarcode: { $ifNull: ["$_firstVariant.barcode", ""] },
                inboundImeis: safeArray("$_firstVariant.imeis"),
                inboundImei1: {
                    $cond: [
                        { $eq: [{ $type: "$_firstImei" }, "object"] },
                        { $ifNull: ["$_firstImei.imei1", ""] },
                        {
                            $cond: [
                                { $eq: [{ $type: "$_firstImei" }, "string"] },
                                "$_firstImei",
                                ""
                            ]
                        }
                    ]
                },
                inboundImei2: {
                    $cond: [
                        { $eq: [{ $type: "$_firstImei" }, "object"] },
                        { $ifNull: ["$_firstImei.imei2", ""] },
                        ""
                    ]
                },
                physicalGrade: {
                    $ifNull: [
                        "$exchangeDetails.physicalGrade",
                        { $ifNull: ["$_firstProdVariant.physicalGrade", "good"] }
                    ]
                },
                batteryHealth: {
                    $ifNull: [
                        "$exchangeDetails.batteryHealth",
                        { $ifNull: ["$_firstProdVariant.batteryHealth", null] }
                    ]
                },
                usedTime: { $ifNull: ["$exchangeDetails.usedTime", ""] },
                accessories: {
                    $ifNull: [
                        "$exchangeDetails.accessories",
                        { box: false, charger: false, memo: false }
                    ]
                },
                hasRepairHistory: { $eq: ["$exchangeDetails.hasRepairHistory", true] },
                repairHistoryDetails: { $ifNull: ["$exchangeDetails.repairHistoryDetails", ""] },
                hasDeviceIssues: { $eq: ["$exchangeDetails.hasDeviceIssues", true] },
                deviceIssuesDetails: { $ifNull: ["$exchangeDetails.deviceIssuesDetails", ""] },
                phonePhotos: safeArray("$exchangeDetails.phonePhotos"),

                productStatus: { $ifNull: ["$_inboundProd.status", null] },
                productStock: "$_inboundStock",
                deviceStatus: {
                    $cond: [
                        { $eq: [{ $ifNull: ["$_inboundProd", null] }, null] },
                        {
                            $cond: [
                                { $eq: ["$exchangeDetails.isPendingRepair", true] },
                                "pending_repair",
                                "removed"
                            ]
                        },
                        {
                            $switch: {
                                branches: [
                                    { case: { $eq: ["$_inboundProd.status", "pending_repair"] }, then: "pending_repair" },
                                    { case: { $in: ["$_inboundProd.status", ["inactive", "deactive"]] }, then: "inactive" },
                                    { case: { $eq: ["$_inboundProd.status", "sold"] }, then: "sold" },
                                    { case: { $lte: ["$_inboundStock", 0] }, then: "sold" }
                                ],
                                default: "active"
                            }
                        }
                    ]
                },
                isPendingRepair: {
                    $cond: [
                        { $ne: [{ $ifNull: ["$_inboundProd", null] }, null] },
                        { $eq: ["$_inboundProd.status", "pending_repair"] },
                        { $eq: ["$exchangeDetails.isPendingRepair", true] }
                    ]
                },

                hasStoreDevice: {
                    $or: [
                        { $ne: [{ $ifNull: ["$_sale", null] }, null] },
                        { $ne: [{ $ifNull: ["$_targetProd", null] }, null] }
                    ]
                },
                saleId: { $ifNull: ["$_sale._id", null] },
                saleInvoiceNo: { $ifNull: ["$_sale.invoiceNo", null] },
                targetProduct: {
                    $cond: [
                        {
                            $or: [
                                { $ne: [{ $ifNull: ["$_sale", null] }, null] },
                                { $ne: [{ $ifNull: ["$_targetProd", null] }, null] }
                            ]
                        },
                        {
                            productId: { $ifNull: ["$_saleFirstItem.productId", { $ifNull: ["$_targetProd.productId", null] }] },
                            variantId: { $ifNull: ["$_saleFirstItem.variantId", { $ifNull: ["$_targetProd.variantId", ""] }] },
                            name: { $ifNull: ["$_targetProd.name", { $ifNull: ["$_saleFirstItem.name", ""] }] },
                            brand: { $ifNull: ["$_targetProd.brand", { $ifNull: ["$_saleFirstItem.brand", ""] }] },
                            model: { $ifNull: ["$_targetProd.model", { $ifNull: ["$_saleFirstItem.model", ""] }] },
                            image: { $ifNull: ["$_targetProd.image", { $ifNull: ["$_saleFirstItem.image", ""] }] },
                            variantTitle: { $ifNull: ["$_targetProd.variantTitle", { $ifNull: ["$_saleFirstItem.variantTitle", "Standard"] }] },
                            barcode: { $ifNull: ["$_targetProd.barcode", { $ifNull: ["$_saleFirstItem.barcode", ""] }] },
                            mrp: toSafeNumber({ $ifNull: ["$_sale.subtotal", { $ifNull: ["$_targetProd.mrp", 0] }] }),
                            discountType: { $ifNull: ["$_sale.discountType", { $ifNull: ["$_targetProd.discountType", "flat"] }] },
                            discountValue: toSafeNumber({ $ifNull: ["$_sale.discountValue", { $ifNull: ["$_targetProd.discountValue", 0] }] }),
                            discountAmount: toSafeNumber({ $ifNull: ["$_sale.discountAmount", { $ifNull: ["$_targetProd.discountAmount", 0] }] }),
                            finalPrice: toSafeNumber({ $ifNull: ["$_sale.totalPayable", { $ifNull: ["$_targetProd.finalPrice", { $ifNull: ["$_targetProd.price", 0] }] }] }),
                            selectedImei: {
                                $ifNull: [
                                    { $arrayElemAt: [safeArray("$_saleFirstItem.imeis"), 0] },
                                    {
                                        $ifNull: [
                                            "$_targetProd.selectedImei",
                                            { $arrayElemAt: [safeArray("$_targetProd.imeis"), 0] }
                                        ]
                                    }
                                ]
                            },
                            imeis: {
                                $cond: [
                                    { $gt: [{ $size: safeArray("$_saleFirstItem.imeis") }, 0] },
                                    safeArray("$_saleFirstItem.imeis"),
                                    safeArray("$_targetProd.imeis")
                                ]
                            }
                        },
                        null
                    ]
                },

                exchangeValue: toSafeNumber({ $ifNull: ["$subtotal", { $ifNull: ["$_firstVariant.purchasePrice", 0] }] }),
                repairCost: toSafeNumber({ $ifNull: ["$extraCost", { $ifNull: ["$exchangeDetails.repairCost", 0] }] }),
                targetResalePrice: toSafeNumber({
                    $ifNull: [
                        "$_firstProdVariant.mrp",
                        { $ifNull: ["$_firstVariant.mrp", { $ifNull: ["$_firstVariant.retailPrice", 0] }] }
                    ]
                }),
                storeBasePrice: toSafeNumber({
                    $ifNull: [
                        "$_sale.subtotal",
                        { $ifNull: ["$_settlement.storeBasePrice", { $ifNull: ["$_targetProd.mrp", 0] }] }
                    ]
                }),
                storeDiscountAmount: toSafeNumber({
                    $ifNull: [
                        "$_sale.discountAmount",
                        { $ifNull: ["$_settlement.discountAmount", { $ifNull: ["$_targetProd.discountAmount", 0] }] }
                    ]
                }),
                storeFinalPrice: toSafeNumber({
                    $ifNull: [
                        "$_sale.totalPayable",
                        { $ifNull: ["$_settlement.targetPrice", { $ifNull: ["$_targetProd.finalPrice", { $ifNull: ["$_targetProd.price", 0] }] }] }
                    ]
                }),

                customerPaidAmount: {
                    $cond: [
                        { $gt: [{ $size: safeArray("$_sale.payments") }, 0] },
                        {
                            $reduce: {
                                input: safeArray("$_sale.payments"),
                                initialValue: 0,
                                in: {
                                    $cond: [
                                        { $ne: ["$$this.method", "Exchange"] },
                                        { $add: ["$$value", toSafeNumber("$$this.amount")] },
                                        "$$value"
                                    ]
                                }
                            }
                        },
                        toSafeNumber({ $ifNull: ["$_sale.cashPaid", 0] })
                    ]
                },
                shopPayoutAmount: {
                    $cond: [
                        { $gt: [{ $size: safeArray("$payments") }, 0] },
                        {
                            $reduce: {
                                input: safeArray("$payments"),
                                initialValue: 0,
                                in: {
                                    $cond: [
                                        { $ne: ["$$this.method", "Exchange"] },
                                        { $add: ["$$value", toSafeNumber("$$this.amount")] },
                                        "$$value"
                                    ]
                                }
                            }
                        },
                        toSafeNumber({ $ifNull: ["$_sale.shopPayout", 0] })
                    ]
                },

                customerDue: toSafeNumber({ $ifNull: ["$_sale.dueAmount", 0] }),
                shopDue: toSafeNumber({ $ifNull: ["$dueAmount", 0] }),
                purchasePaymentStatus: { $ifNull: ["$paymentStatus", "paid"] },
                salePaymentStatus: { $ifNull: ["$_sale.paymentStatus", null] },
                salePaymentMethod: { $ifNull: ["$_sale.paymentMethod", null] },
                salePayments: safeArray("$_sale.payments"),

                cashPaymentMethod: {
                    $ifNull: [
                        {
                            $arrayElemAt: [
                                {
                                    $map: {
                                        input: {
                                            $filter: {
                                                input: {
                                                    $concatArrays: [
                                                        safeArray("$payments"),
                                                        safeArray("$_sale.payments")
                                                    ]
                                                },
                                                as: "p",
                                                cond: {
                                                    $and: [
                                                        { $eq: [{ $type: "$$p.method" }, "string"] },
                                                        { $ne: ["$$p.method", ""] },
                                                        { $ne: ["$$p.method", "Exchange"] },
                                                        { $gt: [toSafeNumber("$$p.amount"), 0] }
                                                    ]
                                                }
                                            }
                                        },
                                        as: "cp",
                                        in: "$$cp.method"
                                    }
                                },
                                0
                            ]
                        },
                        {
                            $cond: [
                                { $and: [{ $eq: [{ $type: "$paymentMethod" }, "string"] }, { $ne: ["$paymentMethod", ""] }] },
                                "$paymentMethod",
                                { $cond: ["$hasStoreDevice", "Exchange", "Due"] }
                            ]
                        }
                    ]
                },
                ...(includeFullRelations ? {
                    inboundProduct: { $ifNull: ["$_inboundProd", null] },
                    linkedSale: { $ifNull: ["$_sale", null] }
                } : {})
            }
        },
        // 5. Derived investment, profit, net difference, option classification, & unified settlement status
        {
            $addFields: {
                totalInvestment: toSafeNumber({
                    $ifNull: ["$totalCost", { $add: ["$exchangeValue", "$repairCost"] }]
                }),
                netDifference: {
                    $cond: [
                        "$hasStoreDevice",
                        { $subtract: ["$storeFinalPrice", "$exchangeValue"] },
                        { $multiply: ["$exchangeValue", -1] }
                    ]
                },
                totalDue: { $add: ["$customerDue", "$shopDue"] }
            }
        },
        {
            $addFields: {
                expectedProfit: {
                    $cond: [
                        { $gt: ["$targetResalePrice", 0] },
                        { $subtract: ["$targetResalePrice", "$totalInvestment"] },
                        0
                    ]
                },
                isResalePriceSet: {
                    $and: [
                        { $gt: ["$targetResalePrice", 0] },
                        { $ne: ["$exchangeDetails.isResalePriceSet", false] }
                    ]
                },
                optionId: {
                    $cond: [
                        {
                            $and: [
                                { $ne: [{ $ifNull: ["$_settlement", null] }, null] },
                                { $in: ["$exchangeDetails.optionId", [1, 2, 3, 4]] }
                            ]
                        },
                        "$exchangeDetails.optionId",
                        {
                            $cond: [
                                { $not: ["$hasStoreDevice"] },
                                4,
                                {
                                    $switch: {
                                        branches: [
                                            { case: { $eq: ["$netDifference", 0] }, then: 1 },
                                            { case: { $gt: ["$netDifference", 0] }, then: 2 }
                                        ],
                                        default: 3
                                    }
                                }
                            ]
                        }
                    ]
                },
                isSettled: { $lte: ["$totalDue", 0] },
                paymentStatus: {
                    $cond: [
                        { $lte: ["$totalDue", 0] },
                        "paid",
                        {
                            $cond: [
                                { $gt: ["$customerDue", 0] },
                                { $ifNull: ["$salePaymentStatus", "partial"] },
                                { $ifNull: ["$purchasePaymentStatus", "due"] }
                            ]
                        }
                    ]
                }
            }
        },
        {
            $addFields: {
                settlementStatus: "$paymentStatus",
                optionType: {
                    $switch: {
                        branches: [
                            { case: { $eq: ["$optionId", 1] }, then: "Exchange" },
                            { case: { $eq: ["$optionId", 2] }, then: "Pay-In" },
                            { case: { $eq: ["$optionId", 3] }, then: "Pay-Out" },
                            { case: { $eq: ["$optionId", 4] }, then: "Purchase" }
                        ],
                        default: { $ifNull: ["$exchangeDetails.optionType", "Exchange"] }
                    }
                },
                optionKey: {
                    $switch: {
                        branches: [
                            { case: { $eq: ["$optionId", 1] }, then: "EXCHANGE" },
                            { case: { $eq: ["$optionId", 2] }, then: "PAY_IN" },
                            { case: { $eq: ["$optionId", 3] }, then: "PAY_OUT" },
                            { case: { $eq: ["$optionId", 4] }, then: "PURCHASE" }
                        ],
                        default: "EXCHANGE"
                    }
                }
            }
        },
        // 6. Strip temporary internal helper fields
        {
            $project: {
                _linkedSaleDocs: 0,
                _inboundProductDocs: 0,
                _sale: 0,
                _inboundProd: 0,
                _firstVariant: 0,
                _firstProdVariant: 0,
                _firstImei: 0,
                _targetProd: 0,
                _saleFirstItem: 0,
                _settlement: 0,
                _inboundStock: 0
            }
        }
    ];
}

const getExchanges = async (req, res) => {
    const { purchaseCollection } = getCollections();

    try {
        const {
            search,
            q,
            startDate,
            endDate,
            optionType,
            type,
            optionId,
            paymentStatus,
            paymentMethod,
            physicalGrade,
            grade,
            deviceStatus,
            status,
            isPendingRepair,
            hasImei,
            hasDeviceIssues,
            minAmount,
            maxAmount,
            page,
            limit,
            sortBy,
            sortOrder,
            raw
        } = req.query;

        const enrichmentStages = buildExchangeEnrichmentStages({ includeFullRelations: false });

        // Support raw flat array if explicitly requested
        if (raw === "true") {
            const rawExchanges = await purchaseCollection.aggregate([
                { $match: baseExchangeMatch },
                { $sort: { createdAt: -1, _id: -1 } },
                ...enrichmentStages
            ]).toArray();
            return res.send(rawExchanges);
        }

        const preLookupConditions = [];
        const postEnrichConditions = [];
        let hasActiveFilters = false;

        // 1. Date range filter on purchaseDate (Asia/Dhaka half-open BSON Date range, applied before $lookup)
        if (startDate || endDate) {
            const dateRange = buildDhakaDateRange(startDate, endDate);
            if (dateRange) {
                hasActiveFilters = true;
                preLookupConditions.push({ purchaseDate: dateRange });
            }
        }

        // 2. Has IMEI filter (applied before $lookup)
        if (hasImei !== undefined && hasImei !== "" && hasImei !== "all") {
            hasActiveFilters = true;
            if (hasImei === "true" || hasImei === true) {
                preLookupConditions.push({ hasImei: true });
            } else if (hasImei === "false" || hasImei === false) {
                preLookupConditions.push({
                    $or: [{ hasImei: false }, { hasImei: { $exists: false } }]
                });
            }
        }

        // 3. Global search across exchangeNo, saleInvoiceNo, customer KYC, inbound & outbound phones, IMEIs, & paymentIds
        const searchTerm = (search || q || "").trim();
        if (searchTerm) {
            hasActiveFilters = true;
            const regex = new RegExp(searchTerm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
            postEnrichConditions.push({
                $or: [
                    { exchangeNo: regex },
                    { invoiceNo: regex },
                    { saleInvoiceNo: regex },
                    { productName: regex },
                    { productBrand: regex },
                    { productModel: regex },
                    { customerName: regex },
                    { "customer.phone": regex },
                    { "customer.nid": regex },
                    { "customer.address": regex },
                    { inboundVariantTitle: regex },
                    { inboundBarcode: regex },
                    { inboundImei1: regex },
                    { inboundImei2: regex },
                    { "variants.variantId": regex },
                    { "variants.barcode": regex },
                    { "variants.imeis.imei1": regex },
                    { "variants.imeis.imei2": regex },
                    { "targetProduct.name": regex },
                    { "targetProduct.brand": regex },
                    { "targetProduct.model": regex },
                    { "targetProduct.variantTitle": regex },
                    { "targetProduct.barcode": regex },
                    { "targetProduct.selectedImei.imei1": regex },
                    { "targetProduct.selectedImei.imei2": regex },
                    { "targetProduct.selectedImei": regex },
                    { "targetProduct.imeis.imei1": regex },
                    { "targetProduct.imeis.imei2": regex },
                    { "targetProduct.imeis": regex },
                    { cashPaymentMethod: regex },
                    { paymentMethod: regex },
                    { "payments.paymentId": regex },
                    { "salePayments.paymentId": regex }
                ]
            });
        }

        // 4. Exchange Option Type filter (1: Exchange, 2: Pay-In, 3: Pay-Out, 4: Purchase)
        const rawOption = String(optionId || optionType || type || "").trim().toLowerCase();
        if (rawOption && rawOption !== "all") {
            const optionMap = {
                "1": 1, "exchange": 1, "swap": 1,
                "2": 2, "pay-in": 2, "pay_in": 2, "payin": 2,
                "3": 3, "pay-out": 3, "pay_out": 3, "payout": 3,
                "4": 4, "purchase": 4, "buyback": 4
            };
            if (optionMap[rawOption] !== undefined) {
                hasActiveFilters = true;
                postEnrichConditions.push({ optionId: optionMap[rawOption] });
            }
        }

        // 5. Unified Settlement Payment Status filter (paid, partial, due, unsettled)
        const rawPayStatus = String(paymentStatus || "").trim().toLowerCase();
        if (rawPayStatus && rawPayStatus !== "all") {
            hasActiveFilters = true;
            if (rawPayStatus === "unsettled" || rawPayStatus === "unpaid") {
                postEnrichConditions.push({ totalDue: { $gt: 0 } });
            } else if (rawPayStatus === "settled") {
                postEnrichConditions.push({ paymentStatus: "paid" });
            } else {
                postEnrichConditions.push({ paymentStatus: rawPayStatus });
            }
        }

        // 6. Payment Method filter (Cash, bKash, Nagad, Card, Bank Transfer, Others, Exchange)
        const rawPayMethod = String(paymentMethod || "").trim();
        if (rawPayMethod && rawPayMethod.toLowerCase() !== "all") {
            hasActiveFilters = true;
            const exactMethodRegex = new RegExp(`^${rawPayMethod.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i");
            if (rawPayMethod.toLowerCase() === "exchange") {
                postEnrichConditions.push({ cashPaymentMethod: exactMethodRegex });
            } else {
                postEnrichConditions.push({
                    $or: [
                        { cashPaymentMethod: exactMethodRegex },
                        { payments: { $elemMatch: { method: exactMethodRegex, amount: { $gt: 0 } } } },
                        { salePayments: { $elemMatch: { method: exactMethodRegex, amount: { $gt: 0 } } } }
                    ]
                });
            }
        }

        // 7. Physical Condition Grade filter (good, average, damaged, faulty)
        const rawGrade = String(physicalGrade || grade || "").trim().toLowerCase();
        if (rawGrade && rawGrade !== "all") {
            hasActiveFilters = true;
            postEnrichConditions.push({ physicalGrade: rawGrade });
        }

        // 8. Live Inbound Device Status filter (active, pending_repair, sold, inactive, removed)
        const rawDeviceStatus = String(deviceStatus || status || "").trim().toLowerCase();
        if (rawDeviceStatus && rawDeviceStatus !== "all") {
            hasActiveFilters = true;
            const normalizedFilterStatus = rawDeviceStatus === "deactive" ? "inactive" : rawDeviceStatus;
            postEnrichConditions.push({ deviceStatus: normalizedFilterStatus });
        }

        // 9. Pending Repair boolean filter
        if (isPendingRepair !== undefined && isPendingRepair !== "" && isPendingRepair !== "all") {
            hasActiveFilters = true;
            postEnrichConditions.push({ isPendingRepair: isPendingRepair === "true" || isPendingRepair === true });
        }

        // 10. Has Device Issues boolean filter
        if (hasDeviceIssues !== undefined && hasDeviceIssues !== "" && hasDeviceIssues !== "all") {
            hasActiveFilters = true;
            postEnrichConditions.push({ hasDeviceIssues: hasDeviceIssues === "true" || hasDeviceIssues === true });
        }

        // 11. Exchange Valuation Amount Range filter
        if (minAmount !== undefined && minAmount !== "" && !isNaN(Number(minAmount))) {
            hasActiveFilters = true;
            postEnrichConditions.push({ exchangeValue: { $gte: Number(minAmount) } });
        }
        if (maxAmount !== undefined && maxAmount !== "" && !isNaN(Number(maxAmount))) {
            hasActiveFilters = true;
            postEnrichConditions.push({ exchangeValue: { $lte: Number(maxAmount) } });
        }

        // Pagination & Sorting setup
        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.max(1, Math.min(200, parseInt(limit, 10) || 10));
        const skipNum = (pageNum - 1) * limitNum;

        const allowedSortFields = [
            "createdAt",
            "purchaseDate",
            "exchangeValue",
            "totalInvestment",
            "totalCost",
            "storeFinalPrice",
            "targetResalePrice",
            "netDifference",
            "customerPaidAmount",
            "shopPayoutAmount",
            "totalDue",
            "customerDue",
            "shopDue",
            "exchangeNo",
            "productName",
            "customerName"
        ];
        const sortField = allowedSortFields.includes(sortBy) ? sortBy : "createdAt";
        const sortDirection = sortOrder === "asc" ? 1 : -1;

        const statsGroupStage = {
            $group: {
                _id: null,
                totalExchanges: { $sum: 1 },
                totalExchangeValue: { $sum: "$exchangeValue" },
                totalStoreDeviceValue: { $sum: "$storeFinalPrice" },
                totalRepairCost: { $sum: "$repairCost" },
                totalInvestment: { $sum: "$totalInvestment" },
                totalTargetResaleValue: { $sum: "$targetResalePrice" },
                totalCashIn: { $sum: "$customerPaidAmount" },
                totalCashOut: { $sum: "$shopPayoutAmount" },
                totalCustomerDue: { $sum: "$customerDue" },
                totalShopDue: { $sum: "$shopDue" },
                totalDue: { $sum: "$totalDue" },
                avgExchangeValue: { $avg: "$exchangeValue" },
                pendingRepairCount: {
                    $sum: { $cond: [{ $eq: ["$deviceStatus", "pending_repair"] }, 1, 0] }
                },
                activeStockCount: {
                    $sum: { $cond: [{ $eq: ["$deviceStatus", "active"] }, 1, 0] }
                },
                resoldCount: {
                    $sum: { $cond: [{ $eq: ["$deviceStatus", "sold"] }, 1, 0] }
                },
                exchangeCount: {
                    $sum: { $cond: [{ $eq: ["$optionId", 1] }, 1, 0] }
                },
                payInCount: {
                    $sum: { $cond: [{ $eq: ["$optionId", 2] }, 1, 0] }
                },
                payOutCount: {
                    $sum: { $cond: [{ $eq: ["$optionId", 3] }, 1, 0] }
                },
                purchaseCount: {
                    $sum: { $cond: [{ $eq: ["$optionId", 4] }, 1, 0] }
                }
            }
        };

        const statsProjectStage = {
            $project: {
                _id: 0,
                totalExchanges: 1,
                totalExchangeValue: { $round: ["$totalExchangeValue", 2] },
                totalStoreDeviceValue: { $round: ["$totalStoreDeviceValue", 2] },
                totalRepairCost: { $round: ["$totalRepairCost", 2] },
                totalInvestment: { $round: ["$totalInvestment", 2] },
                totalTargetResaleValue: { $round: ["$totalTargetResaleValue", 2] },
                totalCashIn: { $round: ["$totalCashIn", 2] },
                totalCashOut: { $round: ["$totalCashOut", 2] },
                netCashFlow: { $round: [{ $subtract: ["$totalCashIn", "$totalCashOut"] }, 2] },
                totalCustomerDue: { $round: ["$totalCustomerDue", 2] },
                totalShopDue: { $round: ["$totalShopDue", 2] },
                totalDue: { $round: ["$totalDue", 2] },
                avgExchangeValue: { $round: [{ $ifNull: ["$avgExchangeValue", 0] }, 2] },
                pendingRepairCount: 1,
                activeStockCount: 1,
                resoldCount: 1,
                optionCounts: {
                    exchange: "$exchangeCount",
                    payIn: "$payInCount",
                    payOut: "$payOutCount",
                    purchase: "$purchaseCount"
                }
            }
        };

        const initialMatch = preLookupConditions.length > 0
            ? { $and: [baseExchangeMatch, ...preLookupConditions] }
            : baseExchangeMatch;

        const postEnrichMatchStage = postEnrichConditions.length > 0
            ? [{ $match: { $and: postEnrichConditions } }]
            : [];

        // Filtered aggregation pipeline with $facet
        const pipeline = [
            { $match: initialMatch },
            ...enrichmentStages,
            ...postEnrichMatchStage,
            {
                $facet: {
                    summary: [statsGroupStage, statsProjectStage],
                    exchanges: [
                        { $sort: { [sortField]: sortDirection, _id: sortDirection } },
                        { $skip: skipNum },
                        { $limit: limitNum }
                    ]
                }
            }
        ];

        // Overall lifetime summary (unfiltered stats across all exchanges)
        const overallPipeline = [
            { $match: baseExchangeMatch },
            ...enrichmentStages,
            statsGroupStage,
            statsProjectStage
        ];

        const [facetResult, overallResult] = await Promise.all([
            purchaseCollection.aggregate(pipeline).toArray(),
            hasActiveFilters
                ? purchaseCollection.aggregate(overallPipeline).toArray()
                : Promise.resolve(null)
        ]);

        const facetData = facetResult[0] || { summary: [], exchanges: [] };
        const defaultSummary = {
            totalExchanges: 0,
            totalExchangeValue: 0,
            totalStoreDeviceValue: 0,
            totalRepairCost: 0,
            totalInvestment: 0,
            totalTargetResaleValue: 0,
            totalCashIn: 0,
            totalCashOut: 0,
            netCashFlow: 0,
            totalCustomerDue: 0,
            totalShopDue: 0,
            totalDue: 0,
            avgExchangeValue: 0,
            pendingRepairCount: 0,
            activeStockCount: 0,
            resoldCount: 0,
            optionCounts: {
                exchange: 0,
                payIn: 0,
                payOut: 0,
                purchase: 0
            }
        };

        const filteredStats = facetData.summary[0] || defaultSummary;
        const overallStats = hasActiveFilters
            ? (overallResult?.[0] || defaultSummary)
            : filteredStats;

        const totalCount = filteredStats.totalExchanges;
        const totalPages = Math.ceil(totalCount / limitNum) || 1;

        res.send({
            success: true,
            exchanges: facetData.exchanges,
            filteredStats,
            overallStats,
            pagination: {
                totalCount,
                totalPages,
                currentPage: pageNum,
                limit: limitNum,
                hasNextPage: pageNum < totalPages,
                hasPrevPage: pageNum > 1
            },
            isFiltered: hasActiveFilters
        });
    } catch (err) {
        console.error("Error fetching exchanges:", err);
        res.status(500).send({ message: "Failed to fetch exchanges", error: err.message });
    }
};

function buildExchangeTransactions(exchange) {
    if (!exchange) return [];

    const purchasePayments = Array.isArray(exchange.payments) ? exchange.payments : [];
    const salePayments = Array.isArray(exchange.salePayments) ? exchange.salePayments : [];
    const hasPurchaseExchangeCredit = purchasePayments.some((p) => p?.method === "Exchange");

    const normalizeEntry = (entry, source) => {
        const note = typeof entry?.note === "string" ? entry.note : "";
        const description = typeof entry?.description === "string" ? entry.description : note;
        const hasRemainingDue = entry?.remainingDue !== undefined && entry?.remainingDue !== null && entry?.remainingDue !== "";
        const parsedRemainingDue = hasRemainingDue ? Number(entry.remainingDue) : null;

        return {
            paymentId: entry?.paymentId || "",
            method: entry?.method || "",
            amount: Number(entry?.amount) || 0,
            date: entry?.date || null,
            description,
            note,
            remainingDue: Number.isFinite(parsedRemainingDue) ? parsedRemainingDue : null,
            source
        };
    };

    const combined = [
        ...purchasePayments.map((p) => normalizeEntry(p, "purchase")),
        ...salePayments
            .filter((p) => !(hasPurchaseExchangeCredit && p?.method === "Exchange"))
            .map((p) => normalizeEntry(p, "sale"))
    ].filter((tx) => tx.amount > 0);

    combined.sort((a, b) => {
        const tA = a.date ? new Date(a.date).getTime() : 0;
        const tB = b.date ? new Date(b.date).getTime() : 0;
        return (Number.isNaN(tA) ? 0 : tA) - (Number.isNaN(tB) ? 0 : tB);
    });

    return combined;
}

const getExchangeById = async (req, res) => {
    const { purchaseCollection, salesCollection, productCollection } = getCollections();

    try {
        const { id } = req.params;
        const trimmedId = String(id || "").trim();
        if (!trimmedId) {
            return res.status(400).send({ message: "Exchange identifier is required" });
        }

        const orIdMatch = [{ exchangeNo: trimmedId }, { invoiceNo: trimmedId }];
        if (ObjectId.isValid(trimmedId)) {
            orIdMatch.push({ _id: new ObjectId(trimmedId) });
        }

        const fullEnrichmentStages = buildExchangeEnrichmentStages({ includeFullRelations: true });

        let results = await purchaseCollection.aggregate([
            { $match: { $and: [baseExchangeMatch, { $or: orIdMatch }] } },
            { $limit: 1 },
            ...fullEnrichmentStages
        ]).toArray();

        // Fallback: allow lookup by linked outbound sale invoiceNo (e.g. IN-XXXXX)
        if (!results || results.length === 0) {
            const linkedSale = await salesCollection.findOne(
                {
                    invoiceNo: trimmedId,
                    $or: [{ isExchange: true }, { saleType: "exchange" }]
                },
                { projection: { exchangeId: 1, exchangeNo: 1 } }
            );

            if (linkedSale) {
                const fallbackOr = [];
                if (linkedSale.exchangeId) {
                    if (ObjectId.isValid(linkedSale.exchangeId)) {
                        fallbackOr.push({ _id: new ObjectId(linkedSale.exchangeId) });
                    }
                    fallbackOr.push({ _id: linkedSale.exchangeId });
                }
                if (linkedSale.exchangeNo) {
                    fallbackOr.push({ exchangeNo: linkedSale.exchangeNo });
                }

                if (fallbackOr.length > 0) {
                    results = await purchaseCollection.aggregate([
                        { $match: { $and: [baseExchangeMatch, { $or: fallbackOr }] } },
                        { $limit: 1 },
                        ...fullEnrichmentStages
                    ]).toArray();
                }
            }
        }

        if (!results || results.length === 0) {
            return res.status(404).send({ message: "Exchange record not found" });
        }

        const exchangeRecord = results[0];
        exchangeRecord.transactions = buildExchangeTransactions(exchangeRecord);

        if (exchangeRecord.targetProduct?.productId && ObjectId.isValid(exchangeRecord.targetProduct.productId)) {
            const targetProductDoc = await productCollection.findOne(
                { _id: new ObjectId(exchangeRecord.targetProduct.productId) },
                {
                    projection: {
                        _id: 1,
                        name: 1,
                        brand: 1,
                        model: 1,
                        image: 1,
                        images: 1,
                        hasImei: 1,
                        status: 1,
                        quantity: 1,
                        variants: 1
                    }
                }
            );
            if (targetProductDoc) {
                const resolvedImg = extractProductImage(targetProductDoc);
                if (!targetProductDoc.image && resolvedImg) {
                    targetProductDoc.image = resolvedImg;
                }
                if (exchangeRecord.targetProduct && !exchangeRecord.targetProduct.image && resolvedImg) {
                    exchangeRecord.targetProduct.image = resolvedImg;
                }
            }
            exchangeRecord.targetProductDoc = targetProductDoc || null;
        } else {
            exchangeRecord.targetProductDoc = null;
        }

        res.send(exchangeRecord);
    } catch (err) {
        console.error("Error fetching exchange details:", err);
        res.status(500).send({ message: "Failed to fetch exchange details", error: err.message });
    }
};

const createExchange = async (req, res) => {
    const { productCollection, purchaseCollection, salesCollection } = getCollections();

    try {
        const data = req.body;
        if (!data || !data.productName || !data.productName.trim()) {
            return res.status(400).send({ message: "Customer exchange device name is required." });
        }
        const variantValidationError = validateVariantSpecsInput(data.variantSpecs);
        if (variantValidationError) {
            return res.status(400).send({ success: false, message: variantValidationError });
        }
        const variantSpec = normalizeExchangeVariantSpecs(data);

        const now = new Date();
        const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

        // Helper: Generate unique Exchange ID: EX-XXXXX
        function generateExchangeNo() {
            let code = '';
            for (let i = 0; i < 5; i++) {
                code += chars[crypto.randomInt(0, chars.length)];
            }
            return `EX-${code}`;
        }

        // Helper: Generate Payment ID: PAY-XXXXX
        function generatePaymentId() {
            let code = '';
            for (let i = 0; i < 5; i++) {
                code += chars[crypto.randomInt(0, chars.length)];
            }
            return `PAY-${code}`;
        }

        // Helper: Generate Sale Invoice ID: IN-XXXXX
        function generateInvoiceNo() {
            let code = '';
            for (let i = 0; i < 5; i++) {
                code += chars[crypto.randomInt(0, chars.length)];
            }
            return `IN-${code}`;
        }

        // Ensure unique exchangeNo
        let exchangeNo = generateExchangeNo();
        while (await purchaseCollection.findOne({ exchangeNo }, { projection: { _id: 1 } })) {
            exchangeNo = generateExchangeNo();
        }

        // 1. Normalize Customer KYC as Supplier
        const customerName = (data.sellerName || "Walk-In Customer").trim();
        const customerPhone = (data.sellerNumber || "").trim();
        const customerAddress = (data.sellerAddress || "").trim();
        const customerNid = (data.sellerNid || "").trim();

        const customerSupplier = {
            supplierId: null,
            type: "customer",
            name: customerName,
            phone: customerPhone,
            address: customerAddress,
            nid: customerNid
        };

        // 2. Normalize Inbound IMEIs
        const imeiList = [];
        if (data.imei1 && data.imei1.trim()) {
            imeiList.push({
                imei1: data.imei1.trim(),
                imei2: (data.imei2 || "").trim()
            });
        }
        const hasImei = imeiList.length > 0;

        // 2b. Pre-validate Target Store Product, Variant & IMEI before creating exchange records
        const hasTargetProduct = Boolean(data.targetProduct && data.targetProduct.productId);
        const isBuybackOnly = !hasTargetProduct; // Option 4
        const getImeiVal = (im) => (typeof im === "object" && im !== null ? String(im.imei1 || "").trim() : String(im || "").trim());
        let preloadedStoreProduct = null;
        let matchedTargetVariantIndex = -1;
        let requestedImeiObj = null;
        let requestedImei1 = "";

        if (!isBuybackOnly && data.targetProduct && data.targetProduct.productId) {
            if (!ObjectId.isValid(data.targetProduct.productId)) {
                return res.status(400).send({ success: false, message: "Invalid target store product ID" });
            }
            const targetProdId = new ObjectId(data.targetProduct.productId);
            preloadedStoreProduct = await productCollection.findOne(
                { _id: targetProdId },
                { projection: { variants: 1, hasImei: 1, status: 1, name: 1, image: 1, images: 1, mrp: 1, retailPrice: 1, isExchange: 1, exchangeNo: 1, warranty: 1 } }
            );

            if (!preloadedStoreProduct || !Array.isArray(preloadedStoreProduct.variants)) {
                return res.status(404).send({ success: false, message: "Target store product not found" });
            }
            if (preloadedStoreProduct.status && preloadedStoreProduct.status !== "active") {
                return res.status(400).send({
                    success: false,
                    message: `Target store product "${preloadedStoreProduct.name || "Device"}" is currently ${preloadedStoreProduct.status} and cannot be exchanged.`
                });
            }

            const tVarId = String(data.targetProduct.variantId || "").trim();
            const tBarcode = String(data.targetProduct.barcode || "").trim();
            const tVarTitle = String(data.targetProduct.variantTitle || "").trim();

            if (tVarId) {
                matchedTargetVariantIndex = preloadedStoreProduct.variants.findIndex(
                    (v) => String(v.variantId || "").trim() === tVarId
                );
            } else if (tBarcode) {
                matchedTargetVariantIndex = preloadedStoreProduct.variants.findIndex(
                    (v) => String(v.barcode || "").trim() === tBarcode
                );
            } else if (tVarTitle) {
                matchedTargetVariantIndex = preloadedStoreProduct.variants.findIndex(
                    (v) => String(v.title || "").trim() === tVarTitle
                );
            } else if (preloadedStoreProduct.variants.length === 1) {
                matchedTargetVariantIndex = 0;
            }

            if (matchedTargetVariantIndex === -1) {
                return res.status(400).send({
                    success: false,
                    message: "Target store product variant could not be identified"
                });
            }

            const targetVariant = preloadedStoreProduct.variants[matchedTargetVariantIndex];
            if ((Number(targetVariant.quantity) || 0) <= 0) {
                return res.status(400).send({
                    success: false,
                    message: `${preloadedStoreProduct.name || "Target product"} (${targetVariant.title || "Standard"}) is out of stock`
                });
            }

            const rawReqImei = data.targetProduct.selectedImei || (Array.isArray(data.targetProduct.imeis) ? data.targetProduct.imeis[0] : null);
            requestedImei1 = getImeiVal(rawReqImei);
            if (data.imei1 && requestedImei1 && String(data.imei1).trim().toLowerCase() === requestedImei1.toLowerCase()) {
                return res.status(400).send({
                    success: false,
                    message: "Customer exchange IMEI cannot be the same as the outbound store device IMEI."
                });
            }
            if (requestedImei1 && Array.isArray(targetVariant.imeis) && targetVariant.imeis.length > 0) {
                const foundImei = targetVariant.imeis.find((im) => getImeiVal(im) === requestedImei1);
                if (!foundImei) {
                    return res.status(400).send({
                        success: false,
                        message: `Selected IMEI (${requestedImei1}) is not available in stock for this variant`
                    });
                }
                requestedImeiObj = foundImei;
            } else if (rawReqImei) {
                requestedImeiObj = rawReqImei;
            }
        }

        // 3. Register Incoming Phone into productCollection (So it can be resold or repaired)
        const exchangeVariantId = await generateVariantId();
        const exchangeValue = roundMoney(Math.max(0, Number(data.exchangeValue) || 0));
        const repairCost = roundMoney(Math.max(0, Number(data.repairCost) || 0));
        const totalInvestment = roundMoney(exchangeValue + repairCost);
        const isPendingRepair = Boolean(data.isPendingRepair);
        const rawTargetResale = Math.max(0, Number(data.targetResalePrice) || 0);
        const isResalePriceSet = rawTargetResale > 0;
        const targetResalePrice = rawTargetResale > 0 ? rawTargetResale : (isPendingRepair ? 0 : exchangeValue);

        const inboundBatch = {
            batchId: new ObjectId().toString(),
            invoiceNo: exchangeNo,
            supplierId: null,
            supplierName: customerName,
            supplierType: "customer",
            purchasePrice: exchangeValue,
            receivedQuantity: 1,
            remainingQuantity: 1,
            imeis: imeiList,
            purchaseDate: now,
            createdAt: now
        };

        const newUsedProductDoc = {
            name: data.productName.trim(),
            brand: (data.brand || "").trim(),
            model: (data.model || "").trim(),
            category: data.category && ObjectId.isValid(data.category) ? new ObjectId(data.category) : data.category,
            condition: "used",
            isExchange: true,
            exchangeNo: exchangeNo,
            productType: variantSpec.productType,
            variantTypes: variantSpec.variantTypes,
            variantAttributes: variantSpec.variantAttributes,
            hasImei: hasImei,
            status: isPendingRepair ? "pending_repair" : "active",
            warranty: 0,
            image: (data.images?.[0]?.url) || (data.phonePhotos?.[0]?.url) || "",
            images: Array.isArray(data.images) && data.images.length > 0
                ? data.images
                : (data.phonePhotos || []).map(p => ({ url: p.url, publicId: p.publicId })),
            variants: [
                {
                    variantId: exchangeVariantId,
                    title: variantSpec.title,
                    combination: variantSpec.combination,
                    attributes: variantSpec.attributes,
                    barcode: (data.imei1 || exchangeVariantId).trim(),
                    purchasePrice: exchangeValue,
                    retailPrice: targetResalePrice,
                    mrp: targetResalePrice,
                    quantity: 1,
                    batches: [inboundBatch],
                    imeis: imeiList,
                    batteryHealth: data.batteryHealth ? Number(data.batteryHealth) : null,
                    physicalGrade: data.physicalGrade || "good",
                    createdAt: now,
                    updatedAt: now
                }
            ],
            quantity: 1,
            createdAt: now,
            updatedAt: now
        };

        const productInsertResult = await productCollection.insertOne(newUsedProductDoc);
        const inboundProductId = productInsertResult.insertedId;

        // 4. Save Inbound Record in purchaseCollection (Stock In)
        const rawShopPayout = Math.max(0, Number(data.shopPayoutAmount) || 0);
        const rawCustomerPaid = Math.max(0, Number(data.customerPaidAmount) || 0);

        const matchedStoreVariant = !isBuybackOnly && preloadedStoreProduct && matchedTargetVariantIndex !== -1
            ? preloadedStoreProduct.variants[matchedTargetVariantIndex]
            : null;
        const dbVariantMrp = Number(
            matchedStoreVariant?.mrp ??
            matchedStoreVariant?.retailPrice ??
            preloadedStoreProduct?.mrp ??
            preloadedStoreProduct?.retailPrice ??
            0
        ) || 0;
        const storeBasePrice = !isBuybackOnly
            ? roundMoney(dbVariantMrp > 0 ? dbVariantMrp : Math.max(0, Number(data.settlementSummary?.storeBasePrice ?? data.targetProduct?.mrp ?? data.targetProduct?.price ?? 0)))
            : 0;
        const discountType = data.discountType === "percent" ? "percent" : "flat";
        const discountValue = !isBuybackOnly
            ? Math.max(0, Number(data.storeDiscount ?? data.targetProduct?.discountValue) || 0)
            : 0;
        const discountAmount = !isBuybackOnly
            ? roundMoney(
                discountType === "percent"
                    ? Math.min(storeBasePrice, (storeBasePrice * Math.min(100, discountValue)) / 100)
                    : Math.min(storeBasePrice, discountValue)
            )
            : 0;
        const storePrice = !isBuybackOnly ? roundMoney(Math.max(0, storeBasePrice - discountAmount)) : 0;

        const netDifference = isBuybackOnly ? roundMoney(-exchangeValue) : roundMoney(storePrice - exchangeValue);
        const isPayOut = !isBuybackOnly && netDifference < 0;
        const isPayIn = !isBuybackOnly && netDifference > 0;

        const customerPaidAmount = isPayIn ? roundMoney(Math.min(netDifference, rawCustomerPaid)) : 0;
        const shopPayoutAmount = isBuybackOnly
            ? roundMoney(Math.min(exchangeValue, rawShopPayout))
            : (isPayOut ? roundMoney(Math.min(Math.abs(netDifference), rawShopPayout)) : 0);

        const selectedCashMethod = String(data.paymentMethod || "Cash").trim() || "Cash";
        const purchasePaid = isBuybackOnly
            ? shopPayoutAmount
            : (isPayOut ? roundMoney(Math.min(exchangeValue, storePrice + shopPayoutAmount)) : exchangeValue);
        const purchaseDue = roundMoney(Math.max(0, exchangeValue - purchasePaid));
        const purchasePaymentMethod = isBuybackOnly
            ? (purchasePaid > 0 ? selectedCashMethod : "")
            : (isPayOut && shopPayoutAmount > 0 ? `Split (Exchange + ${selectedCashMethod})` : "Exchange");
        const purchasePaymentStatus = purchaseDue <= 0 ? "paid" : (purchasePaid > 0 ? "partial" : "due");

        const purchasePayments = isBuybackOnly
            ? (purchasePaid > 0
                ? [{
                    paymentId: generatePaymentId(),
                    method: selectedCashMethod,
                    amount: purchasePaid,
                    date: now,
                    note: "Cash paid to customer for device buyback"
                }]
                : [])
            : [
                {
                    paymentId: generatePaymentId(),
                    method: "Exchange",
                    amount: isPayOut ? storePrice : exchangeValue,
                    date: now,
                    note: `Exchange credit applied for ${data.productName}`
                },
                ...(isPayOut && shopPayoutAmount > 0 ? [{
                    paymentId: generatePaymentId(),
                    method: selectedCashMethod,
                    amount: shopPayoutAmount,
                    date: now,
                    note: "Cash payout to customer for exchange balance"
                }] : [])
            ];

        const resolvedCreateTargetImage = !isBuybackOnly
            ? (String(data.targetProduct?.image || "").trim() || extractProductImage(preloadedStoreProduct))
            : "";
        const normalizedCreateTargetProduct = !isBuybackOnly && data.targetProduct
            ? {
                ...data.targetProduct,
                image: resolvedCreateTargetImage,
                mrp: storeBasePrice,
                discountType,
                discountValue,
                discountAmount,
                finalPrice: storePrice,
                price: storePrice
            }
            : null;

        const purchaseDoc = {
            invoiceNo: exchangeNo,
            exchangeNo: exchangeNo,
            purchaseType: "exchange",
            isExchange: true,
            purchaseDate: now,
            createdAt: now,
            updatedAt: now,

            supplierId: null,
            supplierName: customerName,
            supplier: customerSupplier,

            productId: inboundProductId,
            productName: data.productName.trim(),
            condition: "used",
            hasImei: hasImei,
            totalQuantity: 1,
            totalVariants: 1,
            totalImeis: imeiList.length,
            variants: [
                {
                    variantId: exchangeVariantId,
                    title: variantSpec.title,
                    combination: variantSpec.combination,
                    attributes: variantSpec.attributes,
                    barcode: (data.imei1 || exchangeVariantId).trim(),
                    purchasePrice: exchangeValue,
                    retailPrice: targetResalePrice,
                    mrp: targetResalePrice,
                    quantity: 1,
                    imeis: imeiList
                }
            ],

            subtotal: exchangeValue,
            extraCost: repairCost,
            shippingCost: 0,
            totalCost: totalInvestment,
            paidAmount: purchasePaid,
            dueAmount: purchaseDue,
            paymentStatus: purchasePaymentStatus,
            paymentMethod: purchasePaymentMethod,
            payments: purchasePayments,

            exchangeDetails: {
                optionId: data.settlementSummary?.optionId || (isBuybackOnly ? 4 : 1),
                optionType: data.settlementSummary?.typeName || (isBuybackOnly ? "Purchase" : "Exchange"),
                usedTime: data.usedTime || "",
                batteryHealth: data.batteryHealth,
                physicalGrade: data.physicalGrade || "good",
                accessories: data.accessories || { box: false, charger: false, memo: false },
                hasRepairHistory: Boolean(data.hasRepairHistory),
                repairHistoryDetails: data.repairHistoryDetails || "",
                hasDeviceIssues: Boolean(data.hasDeviceIssues),
                deviceIssuesDetails: data.deviceIssuesDetails || "",
                repairCost: repairCost,
                isPendingRepair: isPendingRepair,
                isResalePriceSet: isResalePriceSet,
                phonePhotos: data.phonePhotos || [],
                targetProduct: normalizedCreateTargetProduct,
                settlementSummary: data.settlementSummary
                    ? {
                        ...data.settlementSummary,
                        storeBasePrice,
                        rawDiscount: discountValue,
                        discountAmount,
                        targetPrice: storePrice,
                        hasStoreDevice: !isBuybackOnly,
                        netDifference
                    }
                    : null
            },

            notes: typeof data.notes === "string" ? data.notes.trim() : "",
            returnStatus: "none",
            refundAmount: 0,
            returns: []
        };

        const purchaseResult = await purchaseCollection.insertOne(purchaseDoc);

        // 5. If Store Device Swapped (Options 1, 2, 3): Deduct Stock & Save to salesCollection
        let saleResult = null;
        let saleInvoiceNo = null;

        if (!isBuybackOnly && data.targetProduct && data.targetProduct.productId && preloadedStoreProduct && matchedTargetVariantIndex !== -1) {
            saleInvoiceNo = generateInvoiceNo();
            const targetProdId = new ObjectId(data.targetProduct.productId);
            const storeProduct = preloadedStoreProduct;
            const matchedVariant = storeProduct.variants[matchedTargetVariantIndex];
            const targetVariantId = String(matchedVariant?.variantId || data.targetProduct.variantId || '').trim();

            if (storeProduct && Array.isArray(storeProduct.variants)) {
                let soldImei = null;
                let soldBaseCost = 0;
                let soldExtraCost = 0;
                let soldBatchCost = null;
                let soldBatchWarranty = null;
                let soldBatchInvoiceNo = "";
                const updatedVariants = storeProduct.variants.map((v, vIdx) => {
                    if (vIdx !== matchedTargetVariantIndex) return v;

                    const newQty = Math.max(0, (Number(v.quantity) || 0) - 1);
                    const batches = Array.isArray(v.batches) ? v.batches : [];
                    let updatedBatches = batches;
                    const firstPositiveBatch = batches.find((b) => (Number(b.purchasePrice) || 0) > 0);
                    const fallbackBaseCost = Math.round(Number(firstPositiveBatch?.purchasePrice ?? v.purchasePrice ?? 0) || 0);
                    const fallbackVariantCost = firstPositiveBatch
                        ? getBatchFallbackUnitCost(firstPositiveBatch)
                        : fallbackBaseCost;

                    if (requestedImei1) {
                        // Deduct the specific batch containing the selected IMEI
                        let imeiBatchIdx = batches.findIndex(
                            (b) => (Number(b.remainingQuantity) || 0) > 0 && Array.isArray(b.imeis) && b.imeis.some((im) => getImeiVal(im) === requestedImei1)
                        );
                        if (imeiBatchIdx === -1) {
                            imeiBatchIdx = batches.findIndex(
                                (b) => Array.isArray(b.imeis) && b.imeis.some((im) => getImeiVal(im) === requestedImei1)
                            );
                        }

                        if (imeiBatchIdx !== -1) {
                            updatedBatches = batches.map((batch, bIdx) => {
                                if (bIdx !== imeiBatchIdx) return batch;
                                const matchedInBatch = batch.imeis.find((im) => getImeiVal(im) === requestedImei1);
                                soldImei = matchedInBatch || requestedImeiObj;
                                const step = deductBatchCost(batch, 1);
                                if (step.deducted > 0) {
                                    soldBaseCost = step.baseCost;
                                    soldExtraCost = step.extraCost;
                                    soldBatchCost = step.totalCost;
                                } else {
                                    soldBaseCost = Math.round(Number(batch.purchasePrice) || fallbackBaseCost);
                                    soldBatchCost = getBatchFallbackUnitCost(batch) || fallbackVariantCost;
                                    soldExtraCost = Math.max(0, soldBatchCost - soldBaseCost);
                                }
                                if (soldBatchWarranty === null && batch.warranty !== undefined && batch.warranty !== null) {
                                    soldBatchWarranty = Math.max(0, Math.round(Number(batch.warranty) || 0));
                                }
                                if (!soldBatchInvoiceNo && batch.invoiceNo) {
                                    soldBatchInvoiceNo = batch.invoiceNo;
                                }
                                return {
                                    ...batch,
                                    remainingQuantity: step.nextRemainingQuantity,
                                    ...(batch.remainingExtraCost !== undefined || batch.allocatedExtraCost !== undefined
                                        ? { remainingExtraCost: step.nextRemainingExtraCost }
                                        : {}),
                                    imeis: batch.imeis.filter((im) => getImeiVal(im) !== requestedImei1)
                                };
                            });
                        } else {
                            // Fallback: deduct 1 unit FIFO from batches if IMEI wasn't stored at batch level
                            let remainingToDeduct = 1;
                            updatedBatches = batches.map((batch) => {
                                if (remainingToDeduct <= 0) return batch;
                                const avail = Number(batch.remainingQuantity) || 0;
                                if (avail <= 0) return batch;
                                remainingToDeduct -= 1;
                                const step = deductBatchCost(batch, 1);
                                soldBaseCost = step.baseCost;
                                soldExtraCost = step.extraCost;
                                soldBatchCost = step.totalCost;
                                if (soldBatchWarranty === null && batch.warranty !== undefined && batch.warranty !== null) {
                                    soldBatchWarranty = Math.max(0, Math.round(Number(batch.warranty) || 0));
                                }
                                if (!soldBatchInvoiceNo && batch.invoiceNo) {
                                    soldBatchInvoiceNo = batch.invoiceNo;
                                }
                                return {
                                    ...batch,
                                    remainingQuantity: step.nextRemainingQuantity,
                                    ...(batch.remainingExtraCost !== undefined || batch.allocatedExtraCost !== undefined
                                        ? { remainingExtraCost: step.nextRemainingExtraCost }
                                        : {})
                                };
                            });
                            soldImei = requestedImeiObj;
                        }
                    } else {
                        // Legacy fallback when no specific IMEI is supplied: FIFO batch deduction
                        let remainingToDeduct = 1;
                        updatedBatches = batches.map((batch) => {
                            if (remainingToDeduct <= 0) return batch;
                            const avail = Number(batch.remainingQuantity) || 0;
                            if (avail <= 0) return batch;

                            remainingToDeduct -= 1;
                            const step = deductBatchCost(batch, 1);
                            soldBaseCost = step.baseCost;
                            soldExtraCost = step.extraCost;
                            soldBatchCost = step.totalCost;
                            if (soldBatchWarranty === null && batch.warranty !== undefined && batch.warranty !== null) {
                                soldBatchWarranty = Math.max(0, Math.round(Number(batch.warranty) || 0));
                            }
                            if (!soldBatchInvoiceNo && batch.invoiceNo) {
                                soldBatchInvoiceNo = batch.invoiceNo;
                            }

                            if (Array.isArray(batch.imeis) && batch.imeis.length > 0 && !soldImei) {
                                soldImei = batch.imeis[0];
                                return {
                                    ...batch,
                                    remainingQuantity: step.nextRemainingQuantity,
                                    ...(batch.remainingExtraCost !== undefined || batch.allocatedExtraCost !== undefined
                                        ? { remainingExtraCost: step.nextRemainingExtraCost }
                                        : {}),
                                    imeis: batch.imeis.slice(1)
                                };
                            }

                            return {
                                ...batch,
                                remainingQuantity: step.nextRemainingQuantity,
                                ...(batch.remainingExtraCost !== undefined || batch.allocatedExtraCost !== undefined
                                    ? { remainingExtraCost: step.nextRemainingExtraCost }
                                    : {})
                            };
                        });
                    }

                    if (soldBatchCost === null) {
                        soldBaseCost = fallbackBaseCost;
                        soldBatchCost = fallbackVariantCost;
                        soldExtraCost = Math.max(0, soldBatchCost - soldBaseCost);
                    }

                    let updatedImeis = v.imeis;
                    if (soldImei && Array.isArray(v.imeis)) {
                        const sImei1 = getImeiVal(soldImei);
                        updatedImeis = v.imeis.filter((im) => getImeiVal(im) !== sImei1);
                    }

                    return {
                        ...v,
                        quantity: newQty,
                        batches: updatedBatches,
                        imeis: updatedImeis,
                        updatedAt: now
                    };
                });

                const totalStock = updatedVariants.reduce((sum, v) => sum + (Number(v.quantity) || 0), 0);
                await productCollection.updateOne(
                    { _id: targetProdId },
                    { $set: { variants: updatedVariants, quantity: totalStock, updatedAt: now } }
                );

                // Financials for Sale
                const subtotalPrice = storeBasePrice;
                const discountAmt = discountAmount;
                const exchangeAppliedToSale = roundMoney(Math.min(storePrice, exchangeValue));
                const totalSettledPaid = roundMoney(Math.min(storePrice, exchangeAppliedToSale + customerPaidAmount));
                const customerDue = roundMoney(Math.max(0, storePrice - totalSettledPaid));
                const salePaymentStatus = customerDue <= 0 ? "paid" : (totalSettledPaid > 0 ? "partial" : "due");
                const salePaymentMethod = customerPaidAmount > 0 ? `Split (Exchange + ${selectedCashMethod})` : "Exchange";

                const repairAddon = Math.round(await resolveExchangeRepairAddon(purchaseCollection, storeProduct));
                const totalItemExtraCost = Math.round(soldExtraCost + repairAddon);
                const resolvedUnitCost = Math.round((Number(soldBatchCost) || 0) + repairAddon);

                let resolvedTargetWarranty = 0;
                if (soldBatchWarranty !== null) {
                    resolvedTargetWarranty = soldBatchWarranty;
                } else if (soldBatchInvoiceNo) {
                    const matchedPur = await purchaseCollection.findOne(
                        {
                            invoiceNo: soldBatchInvoiceNo,
                            $or: [{ productId: targetProdId }, { productId: targetProdId.toString() }]
                        },
                        { projection: { warranty: 1 } }
                    );
                    if (matchedPur && matchedPur.warranty !== undefined && matchedPur.warranty !== null) {
                        resolvedTargetWarranty = Math.max(0, Math.round(Number(matchedPur.warranty) || 0));
                    } else if (storeProduct.warranty !== undefined && storeProduct.warranty !== null) {
                        resolvedTargetWarranty = Math.max(0, Math.round(Number(storeProduct.warranty) || 0));
                    }
                } else if (storeProduct.warranty !== undefined && storeProduct.warranty !== null) {
                    resolvedTargetWarranty = Math.max(0, Math.round(Number(storeProduct.warranty) || 0));
                } else {
                    const fallbackPur = await purchaseCollection.findOne(
                        {
                            warranty: { $gt: 0 },
                            $or: [{ productId: targetProdId }, { productId: targetProdId.toString() }]
                        },
                        { sort: { purchaseDate: -1, createdAt: -1 }, projection: { warranty: 1 } }
                    );
                    if (fallbackPur && Number(fallbackPur.warranty) > 0) {
                        resolvedTargetWarranty = Math.max(0, Math.round(Number(fallbackPur.warranty) || 0));
                    }
                }

                const saleDoc = {
                    invoiceNo: saleInvoiceNo,
                    isExchange: true,
                    saleType: "exchange",
                    exchangeNo: exchangeNo,
                    exchangeId: purchaseResult.insertedId,

                    customer: {
                        name: customerName,
                        phone: customerPhone,
                        address: customerAddress,
                        nid: customerNid
                    },

                    items: [
                        {
                            productId: targetProdId,
                            variantId: targetVariantId,
                            name: data.targetProduct.name,
                            brand: data.targetProduct.brand || "",
                            model: data.targetProduct.model || "",
                            image: resolvedCreateTargetImage,
                            variantTitle: data.targetProduct.variantTitle || "Standard",
                            barcode: data.targetProduct.barcode || "",
                            priceType: "mrp",
                            unitPrice: subtotalPrice,
                            baseCostPrice: Math.round(soldBaseCost),
                            totalBaseCost: Math.round(soldBaseCost),
                            extraUnitCost: totalItemExtraCost,
                            totalExtraCost: totalItemExtraCost,
                            costPrice: resolvedUnitCost,
                            totalCost: resolvedUnitCost,
                            quantity: 1,
                            total: storePrice,
                            warranty: resolvedTargetWarranty,
                            hasImei: Boolean(soldImei),
                            imeis: soldImei ? [soldImei] : [],
                            returnedQuantity: 0,
                            returnedImeis: [],
                            returnStatus: "none"
                        }
                    ],

                    subtotal: subtotalPrice,
                    discountType,
                    discountValue,
                    discountAmount: discountAmt,
                    deliveryFee: 0,
                    totalPayable: storePrice,
                    totalCost: resolvedUnitCost,
                    grossProfit: Math.round(storePrice - resolvedUnitCost),

                    exchangeCredit: exchangeValue,
                    cashPaid: customerPaidAmount,
                    shopPayout: shopPayoutAmount,

                    exchangeDevice: {
                        productName: data.productName.trim(),
                        variantTitle: variantSpec.title,
                        imei1: data.imei1 || "",
                        imei2: data.imei2 || "",
                        condition: "used",
                        exchangeValue: exchangeValue,
                        purchaseInvoiceNo: exchangeNo
                    },

                    paymentMethod: salePaymentMethod,
                    payments: [
                        {
                            paymentId: generatePaymentId(),
                            method: "Exchange",
                            amount: exchangeAppliedToSale,
                            date: now,
                            note: `Exchange credit from ${data.productName}`
                        },
                        ...(customerPaidAmount > 0 ? [{
                            paymentId: generatePaymentId(),
                            method: selectedCashMethod,
                            amount: customerPaidAmount,
                            date: now,
                            note: `Customer pay-in (${selectedCashMethod})`
                        }] : [])
                    ],

                    paidAmount: totalSettledPaid,
                    dueAmount: customerDue,
                    paymentStatus: salePaymentStatus,
                    orderStatus: "completed",
                    returnStatus: "none",
                    refundAmount: 0,
                    returns: [],
                    saleDate: now,
                    createdAt: now,
                    updatedAt: now
                };

                saleResult = await salesCollection.insertOne(saleDoc);
            }
        }

        res.send({
            success: true,
            message: isBuybackOnly ? "Device buyback recorded successfully!" : "Device exchange completed successfully!",
            exchangeNo,
            purchaseId: purchaseResult.insertedId,
            saleInvoiceNo: saleInvoiceNo || null,
            inboundProductId
        });

    } catch (err) {
        console.error("Error processing exchange:", err);
        res.status(500).send({ message: "Failed to process exchange", error: err.message });
    }
};

// Helper: Generate Payment ID for settlement updates
function generateExchangePaymentId() {
    const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    let code = '';
    for (let i = 0; i < 5; i++) {
        code += chars[crypto.randomInt(0, chars.length)];
    }
    return `PAY-${code}`;
}

function generateExchangeCode(prefix = 'IN') {
    const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    let code = '';
    for (let i = 0; i < 5; i++) {
        code += chars[crypto.randomInt(0, chars.length)];
    }
    return `${prefix}-${code}`;
}

function isExchangeSettlementEntry(entry) {
    const hasExplicitRemaining =
        entry?.remainingDue !== null &&
        entry?.remainingDue !== undefined &&
        entry?.remainingDue !== "" &&
        Number.isFinite(Number(entry.remainingDue));
    if (hasExplicitRemaining) return true;

    const text = `${entry?.description || ""} ${entry?.note || ""}`.toLowerCase();
    return text.includes("settlement");
}

async function restoreSoldItemsToInventory(productCollection, soldItems, now) {
    const getImeiVal = (im) => (typeof im === "object" && im !== null ? String(im.imei1 || "").trim() : String(im || "").trim());
    const items = Array.isArray(soldItems) ? soldItems : [];

    for (const soldItem of items) {
        if (!soldItem.productId || !ObjectId.isValid(soldItem.productId)) continue;
        const storeProdId = new ObjectId(soldItem.productId);
        const storeProd = await productCollection.findOne({ _id: storeProdId });
        if (!storeProd || !Array.isArray(storeProd.variants)) continue;

        const restoreQty = Math.max(1, Number(soldItem.quantity) || 1);
        const soldImeis = Array.isArray(soldItem.imeis) ? soldItem.imeis.filter(Boolean) : [];
        const tVarId = String(soldItem.variantId || "").trim();
        const tBarcode = String(soldItem.barcode || "").trim();
        const tVarTitle = String(soldItem.variantTitle || "").trim();

        let matchedIdx = storeProd.variants.findIndex((v) => tVarId && String(v.variantId || "").trim() === tVarId);
        if (matchedIdx === -1 && tBarcode) {
            matchedIdx = storeProd.variants.findIndex((v) => String(v.barcode || "").trim() === tBarcode);
        }
        if (matchedIdx === -1 && tVarTitle) {
            matchedIdx = storeProd.variants.findIndex((v) => String(v.title || "").trim() === tVarTitle);
        }
        if (matchedIdx === -1 && storeProd.variants.length === 1) {
            matchedIdx = 0;
        }

        if (matchedIdx !== -1) {
            const updatedVariants = storeProd.variants.map((v, vIdx) => {
                if (vIdx !== matchedIdx) return v;

                const existingImeis = Array.isArray(v.imeis) ? [...v.imeis] : [];
                for (const sIm of soldImeis) {
                    const sVal = getImeiVal(sIm);
                    if (sVal && !existingImeis.some((im) => getImeiVal(im) === sVal)) {
                        existingImeis.push(sIm);
                    }
                }

                let updatedBatches = Array.isArray(v.batches) ? [...v.batches] : [];
                if (updatedBatches.length > 0) {
                    const targetBatchIdx = updatedBatches.findIndex(
                        (b) => Number(b.remainingQuantity || 0) < Number(b.receivedQuantity || 0)
                    );
                    const bIdx = targetBatchIdx !== -1 ? targetBatchIdx : 0;
                    const targetBatch = updatedBatches[bIdx];
                    const batchImeis = Array.isArray(targetBatch.imeis) ? [...targetBatch.imeis] : [];
                    for (const sIm of soldImeis) {
                        const sVal = getImeiVal(sIm);
                        if (sVal && !batchImeis.some((im) => getImeiVal(im) === sVal)) {
                            batchImeis.push(sIm);
                        }
                    }
                    const restoredExtra = !storeProd.isExchange
                        ? Math.round(Math.max(0, Number(soldItem.totalExtraCost) || 0))
                        : 0;
                    const maxAlloc = targetBatch.allocatedExtraCost !== undefined && targetBatch.allocatedExtraCost !== null
                        ? Math.round(Math.max(0, Number(targetBatch.allocatedExtraCost) || 0))
                        : Infinity;
                    const nextRemExtra = Math.min(
                        maxAlloc,
                        Math.round(Math.max(0, Number(targetBatch.remainingExtraCost) || 0)) + restoredExtra
                    );
                    updatedBatches[bIdx] = {
                        ...targetBatch,
                        remainingQuantity: (Number(targetBatch.remainingQuantity) || 0) + restoreQty,
                        ...(targetBatch.allocatedExtraCost !== undefined || restoredExtra > 0
                            ? { remainingExtraCost: nextRemExtra }
                            : {}),
                        imeis: batchImeis
                    };
                }

                return {
                    ...v,
                    quantity: (Number(v.quantity) || 0) + restoreQty,
                    imeis: existingImeis,
                    batches: updatedBatches,
                    updatedAt: now
                };
            });

            const totalStock = updatedVariants.reduce((sum, v) => sum + (Number(v.quantity) || 0), 0);
            await productCollection.updateOne(
                { _id: storeProdId },
                { $set: { variants: updatedVariants, quantity: totalStock, updatedAt: now } }
            );
        }
    }
}

const updateExchange = async (req, res) => {
    const { purchaseCollection, productCollection, salesCollection } = getCollections();

    try {
        const { id } = req.params;
        const trimmedId = String(id || "").trim();
        if (!trimmedId) {
            return res.status(400).send({ success: false, message: "Exchange identifier is required" });
        }

        const orIdMatch = [{ exchangeNo: trimmedId }, { invoiceNo: trimmedId }];
        if (ObjectId.isValid(trimmedId)) {
            orIdMatch.push({ _id: new ObjectId(trimmedId) });
        }

        const existingExchange = await purchaseCollection.findOne({
            $and: [baseExchangeMatch, { $or: orIdMatch }]
        });

        if (!existingExchange) {
            return res.status(404).send({ success: false, message: "Exchange record not found" });
        }

        const data = req.body || {};
        const now = new Date();

        // Lookup linked inbound product and linked outbound sale
        const inboundProductId = existingExchange.productId && ObjectId.isValid(existingExchange.productId)
            ? new ObjectId(existingExchange.productId)
            : null;
        const inboundProduct = inboundProductId
            ? await productCollection.findOne({ _id: inboundProductId })
            : null;

        const linkedSale = await salesCollection.findOne({
            $or: [
                { exchangeId: existingExchange._id },
                { exchangeId: existingExchange._id.toString() },
                ...(existingExchange.exchangeNo ? [{ exchangeNo: existingExchange.exchangeNo }] : [])
            ]
        });

        // 1. Resolve Customer KYC updates
        const nextCustomerName = data.sellerName !== undefined
            ? String(data.sellerName || "").trim() || "Walk-In Customer"
            : (existingExchange.supplier?.name || existingExchange.supplierName || "Walk-In Customer");
        const nextCustomerPhone = data.sellerNumber !== undefined
            ? String(data.sellerNumber || "").trim()
            : (existingExchange.supplier?.phone || "");
        const nextCustomerNid = data.sellerNid !== undefined
            ? String(data.sellerNid || "").trim()
            : (existingExchange.supplier?.nid || "");
        const nextCustomerAddress = data.sellerAddress !== undefined
            ? String(data.sellerAddress || "").trim()
            : (existingExchange.supplier?.address || "");

        // 2. Resolve Inbound Device & Pricing updates
        const currentProdStock = inboundProduct
            ? (Array.isArray(inboundProduct.variants) && inboundProduct.variants.length > 0
                ? inboundProduct.variants.reduce((sum, v) => sum + (Number(v.quantity) || 0), 0)
                : (Number(inboundProduct.quantity) || 0))
            : 0;
        const isDeviceSoldOrRemoved = !inboundProduct || inboundProduct.status === "sold" || currentProdStock <= 0;

        const nextProductName = isDeviceSoldOrRemoved
            ? existingExchange.productName
            : (data.productName !== undefined ? String(data.productName || "").trim() : existingExchange.productName);
        if (!nextProductName) {
            return res.status(400).send({ success: false, message: "Customer device name cannot be empty" });
        }

        const nextBrand = isDeviceSoldOrRemoved
            ? (inboundProduct?.brand || "")
            : (data.brand !== undefined ? String(data.brand || "").trim() : (inboundProduct?.brand || ""));
        const nextModel = isDeviceSoldOrRemoved
            ? (inboundProduct?.model || "")
            : (data.model !== undefined ? String(data.model || "").trim() : (inboundProduct?.model || ""));
        const firstExVariant = Array.isArray(existingExchange.variants) ? existingExchange.variants[0] : null;
        const firstProdVariant = Array.isArray(inboundProduct?.variants) ? inboundProduct.variants[0] : null;

        if (!isDeviceSoldOrRemoved && data.variantSpecs !== undefined) {
            const variantValidationError = validateVariantSpecsInput(data.variantSpecs);
            if (variantValidationError) {
                return res.status(400).send({ success: false, message: variantValidationError });
            }
        }

        let variantUpdateSpec = null;
        let nextVariantTitle = firstExVariant?.title || firstProdVariant?.title || "Standard";
        if (!isDeviceSoldOrRemoved) {
            if (Array.isArray(data.variantSpecs)) {
                variantUpdateSpec = normalizeExchangeVariantSpecs(data);
                nextVariantTitle = variantUpdateSpec.title;
            } else if (data.variant !== undefined) {
                const rawLegacyVariant = String(data.variant || "").trim();
                nextVariantTitle = rawLegacyVariant || "Standard";
                if (nextVariantTitle === "Standard") {
                    variantUpdateSpec = {
                        hasStructuredSpecs: true,
                        attributes: [],
                        combination: [],
                        variantTypes: [],
                        variantAttributes: [],
                        title: "Standard",
                        productType: "simple"
                    };
                } else {
                    variantUpdateSpec = {
                        hasStructuredSpecs: true,
                        attributes: [{ name: "Variant", value: nextVariantTitle }],
                        combination: [nextVariantTitle],
                        variantTypes: ["Variant"],
                        variantAttributes: [{ name: "Variant", values: [nextVariantTitle] }],
                        title: nextVariantTitle,
                        productType: "variant"
                    };
                }
            }
        }

        const existingDetails = existingExchange.exchangeDetails || {};
        const nextPhysicalGrade = data.physicalGrade !== undefined
            ? String(data.physicalGrade || "good").trim().toLowerCase()
            : (existingDetails.physicalGrade || "good");
        const nextBatteryHealth = data.batteryHealth !== undefined
            ? (data.batteryHealth === null || data.batteryHealth === "" ? null : Number(data.batteryHealth))
            : (existingDetails.batteryHealth ?? null);
        const nextUsedTime = data.usedTime !== undefined
            ? String(data.usedTime || "").trim()
            : (existingDetails.usedTime || "");
        const nextHasDeviceIssues = data.hasDeviceIssues !== undefined
            ? Boolean(data.hasDeviceIssues)
            : Boolean(existingDetails.hasDeviceIssues);
        const nextDeviceIssuesDetails = data.deviceIssuesDetails !== undefined
            ? String(data.deviceIssuesDetails || "").trim()
            : (existingDetails.deviceIssuesDetails || "");
        const nextHasRepairHistory = data.hasRepairHistory !== undefined
            ? Boolean(data.hasRepairHistory)
            : Boolean(existingDetails.hasRepairHistory);
        const nextRepairHistoryDetails = data.repairHistoryDetails !== undefined
            ? String(data.repairHistoryDetails || "").trim()
            : (existingDetails.repairHistoryDetails || "");
        const nextAccessories = data.accessories !== undefined
            ? {
                box: Boolean(data.accessories?.box),
                charger: Boolean(data.accessories?.charger),
                memo: Boolean(data.accessories?.memo)
            }
            : (existingDetails.accessories || { box: false, charger: false, memo: false });

        const exchangeValue = Number(existingExchange.subtotal ?? firstExVariant?.purchasePrice ?? 0);
        const nextRepairCost = data.repairCost !== undefined
            ? roundMoney(Math.max(0, Number(data.repairCost) || 0))
            : roundMoney(Math.max(0, Number(existingExchange.extraCost ?? existingDetails.repairCost ?? 0)));
        const nextTotalInvestment = roundMoney(exchangeValue + nextRepairCost);

        const currentResalePrice = Number(firstProdVariant?.mrp ?? firstExVariant?.mrp ?? firstExVariant?.retailPrice ?? 0);
        const nextTargetResalePrice = isDeviceSoldOrRemoved
            ? currentResalePrice
            : (data.targetResalePrice !== undefined
                ? roundMoney(Math.max(0, Number(data.targetResalePrice) || 0))
                : currentResalePrice);
        const nextIsResalePriceSet = nextTargetResalePrice > 0
            ? true
            : Boolean(existingDetails.isResalePriceSet && nextTargetResalePrice > 0);

        // 3. Validate & resolve Device Lifecycle Status
        let nextDeviceStatus = inboundProduct?.status || (existingDetails.isPendingRepair ? "pending_repair" : "active");
        if (data.deviceStatus !== undefined) {
            const rawReqStatus = String(data.deviceStatus || "").trim().toLowerCase();
            const requestedStatus = rawReqStatus === "deactive" ? "inactive" : rawReqStatus;
            const allowedStatuses = ["active", "pending_repair", "inactive"];
            if (!allowedStatuses.includes(requestedStatus)) {
                return res.status(400).send({
                    success: false,
                    message: "Invalid device status. Allowed: active, pending_repair, inactive"
                });
            }
            if (isDeviceSoldOrRemoved) {
                return res.status(400).send({
                    success: false,
                    message: "Cannot change status because the exchange device has already been resold or removed."
                });
            }
            if (requestedStatus === "active" && nextTargetResalePrice <= 0) {
                return res.status(400).send({
                    success: false,
                    message: "Please set a valid Target Resale Price (> 0) before marking this device Active."
                });
            }
            nextDeviceStatus = requestedStatus;
        }
        const nextIsPendingRepair = nextDeviceStatus === "pending_repair";

        // 4. Handle Due Settlement (if settleDueAmount > 0)
        const rawSettleAmount = data.settleDueAmount ?? data.settlementAmount ?? data.amount;
        const settleDueAmount = Math.max(0, Number(rawSettleAmount) || 0);
        const settlePaymentMethod = String(data.settlePaymentMethod || data.paymentMethod || "Cash").trim() || "Cash";
        const settleNote = typeof data.settleNote === "string" ? data.settleNote.trim() : "";
        const purchaseUpdateFields = {};
        let settledEntry = null;

        if (settleDueAmount > 0) {
            const saleDue = roundMoney(Number(linkedSale?.dueAmount) || 0);
            const purchaseDue = roundMoney(Number(existingExchange.dueAmount) || 0);

            if (saleDue > 0 && linkedSale) {
                const payAmt = roundMoney(Math.min(settleDueAmount, saleDue));
                const newSaleDue = roundMoney(Math.max(0, saleDue - payAmt));
                const newSalePaid = roundMoney((Number(linkedSale.paidAmount) || 0) + payAmt);
                const newCashPaid = roundMoney((Number(linkedSale.cashPaid) || 0) + payAmt);
                const newSalePayStatus = newSaleDue <= 0 ? "paid" : "partial";
                const newPaymentEntry = {
                    paymentId: generateExchangePaymentId(),
                    type: "due_collection",
                    method: settlePaymentMethod,
                    amount: payAmt,
                    date: now,
                    note: settleNote || "Exchange due settlement",
                    remainingDue: newSaleDue
                };

                const saleSetPayload = {
                    paidAmount: newSalePaid,
                    cashPaid: newCashPaid,
                    dueAmount: newSaleDue,
                    paymentStatus: newSalePayStatus,
                    ...(!linkedSale.paymentMethod || linkedSale.paymentMethod === "Exchange"
                        ? { paymentMethod: `Split (Exchange + ${settlePaymentMethod})` }
                        : {}),
                    updatedAt: now
                };
                const saleUpdateOp = Array.isArray(linkedSale.payments)
                    ? { $set: saleSetPayload, $push: { payments: newPaymentEntry } }
                    : { $set: { ...saleSetPayload, payments: [newPaymentEntry] } };

                await salesCollection.updateOne({ _id: linkedSale._id }, saleUpdateOp);
                settledEntry = newPaymentEntry;
            } else if (purchaseDue > 0) {
                const payAmt = roundMoney(Math.min(settleDueAmount, purchaseDue));
                const newPurchaseDue = roundMoney(Math.max(0, purchaseDue - payAmt));
                const newPurchasePaid = roundMoney((Number(existingExchange.paidAmount) || 0) + payAmt);
                const newPurchasePayStatus = newPurchaseDue <= 0 ? "paid" : "partial";
                const newPaymentEntry = {
                    paymentId: generateExchangePaymentId(),
                    method: settlePaymentMethod,
                    amount: payAmt,
                    date: now,
                    note: settleNote || "Shop payout due settlement",
                    remainingDue: newPurchaseDue
                };

                purchaseUpdateFields.paidAmount = newPurchasePaid;
                purchaseUpdateFields.dueAmount = newPurchaseDue;
                purchaseUpdateFields.paymentStatus = newPurchasePayStatus;
                if (!linkedSale && (!existingExchange.paymentMethod || existingExchange.paymentMethod === "Due")) {
                    purchaseUpdateFields.paymentMethod = settlePaymentMethod;
                } else if (linkedSale && (!existingExchange.paymentMethod || existingExchange.paymentMethod === "Exchange")) {
                    purchaseUpdateFields.paymentMethod = `Split (Exchange + ${settlePaymentMethod})`;
                }
                if (Array.isArray(existingExchange.payments)) {
                    purchaseUpdateFields._pushPayment = newPaymentEntry;
                } else {
                    purchaseUpdateFields.payments = [newPaymentEntry];
                }
                settledEntry = newPaymentEntry;

                if (linkedSale) {
                    await salesCollection.updateOne(
                        { _id: linkedSale._id },
                        {
                            $inc: { shopPayout: payAmt },
                            $set: { updatedAt: now }
                        }
                    );
                }
            } else {
                return res.status(400).send({
                    success: false,
                    message: "This exchange has no remaining due balance to settle."
                });
            }
        }

        // 5. Update purchaseCollection (exchange document)
        const updatedPurchaseVariants = Array.isArray(existingExchange.variants)
            ? existingExchange.variants.map((v, idx) =>
                idx === 0
                    ? {
                        ...v,
                        title: nextVariantTitle,
                        ...(variantUpdateSpec ? {
                            combination: variantUpdateSpec.combination,
                            attributes: variantUpdateSpec.attributes
                        } : {}),
                        retailPrice: nextTargetResalePrice,
                        mrp: nextTargetResalePrice
                    }
                    : v
            )
            : existingExchange.variants;

        const { _pushPayment, ...restPurchaseFields } = purchaseUpdateFields;
        const purchaseSetPayload = {
            ...restPurchaseFields,
            supplierName: nextCustomerName,
            "supplier.name": nextCustomerName,
            "supplier.phone": nextCustomerPhone,
            "supplier.nid": nextCustomerNid,
            "supplier.address": nextCustomerAddress,
            productName: nextProductName,
            variants: updatedPurchaseVariants,
            extraCost: nextRepairCost,
            totalCost: nextTotalInvestment,
            "exchangeDetails.physicalGrade": nextPhysicalGrade,
            "exchangeDetails.batteryHealth": nextBatteryHealth,
            "exchangeDetails.usedTime": nextUsedTime,
            "exchangeDetails.hasDeviceIssues": nextHasDeviceIssues,
            "exchangeDetails.deviceIssuesDetails": nextHasDeviceIssues ? nextDeviceIssuesDetails : "",
            "exchangeDetails.hasRepairHistory": nextHasRepairHistory,
            "exchangeDetails.repairHistoryDetails": nextHasRepairHistory ? nextRepairHistoryDetails : "",
            "exchangeDetails.accessories": nextAccessories,
            "exchangeDetails.repairCost": nextRepairCost,
            "exchangeDetails.isPendingRepair": nextIsPendingRepair,
            "exchangeDetails.isResalePriceSet": nextIsResalePriceSet,
            updatedAt: now
        };

        const purchaseUpdateOp = { $set: purchaseSetPayload };
        if (_pushPayment) {
            purchaseUpdateOp.$push = { payments: _pushPayment };
        }
        await purchaseCollection.updateOne({ _id: existingExchange._id }, purchaseUpdateOp);

        // 6. Sync inbound product in productCollection
        if (inboundProduct) {
            const updatedProdVariants = Array.isArray(inboundProduct.variants)
                ? inboundProduct.variants.map((v, idx) => {
                    if (idx !== 0) return v;
                    const updatedBatches = Array.isArray(v.batches)
                        ? v.batches.map((b, bIdx) => (bIdx === 0 ? { ...b, supplierName: nextCustomerName } : b))
                        : v.batches;
                    return {
                        ...v,
                        title: nextVariantTitle,
                        ...(variantUpdateSpec ? {
                            combination: variantUpdateSpec.combination,
                            attributes: variantUpdateSpec.attributes
                        } : {}),
                        retailPrice: nextTargetResalePrice,
                        mrp: nextTargetResalePrice,
                        batteryHealth: nextBatteryHealth,
                        physicalGrade: nextPhysicalGrade,
                        batches: updatedBatches,
                        updatedAt: now
                    };
                })
                : inboundProduct.variants;

            await productCollection.updateOne(
                { _id: inboundProduct._id },
                {
                    $set: {
                        name: nextProductName,
                        brand: nextBrand,
                        model: nextModel,
                        ...(variantUpdateSpec ? {
                            productType: variantUpdateSpec.productType,
                            variantTypes: variantUpdateSpec.variantTypes,
                            variantAttributes: variantUpdateSpec.variantAttributes
                        } : {}),
                        status: isDeviceSoldOrRemoved ? inboundProduct.status : nextDeviceStatus,
                        variants: updatedProdVariants,
                        updatedAt: now
                    }
                }
            );
        }

        // 7. Sync customer KYC & exchange info on linked outbound sale (if any)
        if (linkedSale) {
            await salesCollection.updateOne(
                { _id: linkedSale._id },
                {
                    $set: {
                        "customer.name": nextCustomerName,
                        "customer.phone": nextCustomerPhone,
                        "customer.nid": nextCustomerNid,
                        "customer.address": nextCustomerAddress,
                        "exchangeDevice.productName": nextProductName,
                        "exchangeDevice.variantTitle": nextVariantTitle,
                        updatedAt: now
                    }
                }
            );
        }

        res.send({
            success: true,
            message: "Exchange updated successfully",
            exchangeId: existingExchange._id,
            deviceStatus: isDeviceSoldOrRemoved ? inboundProduct?.status || "removed" : nextDeviceStatus,
            ...(settledEntry ? { settlement: settledEntry } : {})
        });
    } catch (err) {
        console.error("Error updating exchange:", err);
        res.status(500).send({ success: false, message: "Failed to update exchange", error: err.message });
    }
};

const fullUpdateExchange = async (req, res) => {
    const { purchaseCollection, productCollection, salesCollection } = getCollections();

    try {
        const { id } = req.params;
        const trimmedId = String(id || "").trim();
        if (!trimmedId) {
            return res.status(400).send({ success: false, message: "Exchange identifier is required" });
        }

        const orIdMatch = [{ exchangeNo: trimmedId }, { invoiceNo: trimmedId }];
        if (ObjectId.isValid(trimmedId)) {
            orIdMatch.push({ _id: new ObjectId(trimmedId) });
        }

        const existingExchange = await purchaseCollection.findOne({
            $and: [baseExchangeMatch, { $or: orIdMatch }]
        });

        if (!existingExchange) {
            return res.status(404).send({ success: false, message: "Exchange record not found" });
        }

        const data = req.body || {};
        const now = new Date();
        const getImeiVal = (im) => (typeof im === "object" && im !== null ? String(im.imei1 || "").trim() : String(im || "").trim());

        const inboundProductId = existingExchange.productId && ObjectId.isValid(existingExchange.productId)
            ? new ObjectId(existingExchange.productId)
            : null;
        const inboundProduct = inboundProductId
            ? await productCollection.findOne({ _id: inboundProductId })
            : null;

        const linkedSale = await salesCollection.findOne({
            $or: [
                { exchangeId: existingExchange._id },
                { exchangeId: existingExchange._id.toString() },
                ...(existingExchange.exchangeNo ? [{ exchangeNo: existingExchange.exchangeNo }] : [])
            ]
        });

        // Downstream lock checks & existing settlements
        const resaleDoc = await findActiveInboundResale(salesCollection, inboundProductId);

        const currentInboundStock = inboundProduct
            ? (Array.isArray(inboundProduct.variants) && inboundProduct.variants.length > 0
                ? inboundProduct.variants.reduce((sum, v) => sum + (Number(v.quantity) || 0), 0)
                : (Number(inboundProduct.quantity) || 0))
            : 0;
        const isInboundSold = Boolean(resaleDoc) || inboundProduct?.status === "sold" || (Boolean(inboundProduct) && currentInboundStock <= 0);
        const hasOutboundReturn = Boolean(linkedSale && linkedSale.returnStatus && linkedSale.returnStatus !== "none");

        const existingSaleSettlements = (Array.isArray(linkedSale?.payments) ? linkedSale.payments : []).filter(isExchangeSettlementEntry);
        const existingPurchaseSettlements = (Array.isArray(existingExchange.payments) ? existingExchange.payments : []).filter(isExchangeSettlementEntry);

        const saleSettlementRecon = reconcileSubmittedSettlements(
            existingSaleSettlements,
            data.saleSettlements,
            "customer installment"
        );
        if (!saleSettlementRecon.ok) {
            return res.status(400).send({ success: false, message: saleSettlementRecon.message });
        }
        const purchaseSettlementRecon = reconcileSubmittedSettlements(
            existingPurchaseSettlements,
            data.purchaseSettlements,
            "shop payout installment"
        );
        if (!purchaseSettlementRecon.ok) {
            return res.status(400).send({ success: false, message: purchaseSettlementRecon.message });
        }

        const activeSaleSettlements = saleSettlementRecon.items;
        const activePurchaseSettlements = purchaseSettlementRecon.items;
        const saleSettlementsChanged = saleSettlementRecon.changed;
        const purchaseSettlementsChanged = purchaseSettlementRecon.changed;

        const saleSettledTotal = roundMoney(activeSaleSettlements.reduce((sum, p) => sum + (Number(p.amount) || 0), 0));
        const purchaseSettledTotal = roundMoney(activePurchaseSettlements.reduce((sum, p) => sum + (Number(p.amount) || 0), 0));

        // 1. Validate inputs before any database mutation
        const productName = String(data.productName || "").trim();
        if (!productName) {
            return res.status(400).send({ success: false, message: "Customer exchange device name is required." });
        }
        const variantValidationError = validateVariantSpecsInput(data.variantSpecs);
        if (variantValidationError) {
            return res.status(400).send({ success: false, message: variantValidationError });
        }
        const variantSpec = normalizeExchangeVariantSpecs(data);

        const nextImei1 = String(data.imei1 || "").trim();
        const nextImei2 = String(data.imei2 || "").trim();
        const imeiList = [];
        if (nextImei1) {
            imeiList.push({ imei1: nextImei1, imei2: nextImei2 });
        }
        const hasImei = imeiList.length > 0;

        const prevFirstVariant = Array.isArray(existingExchange.variants) ? existingExchange.variants[0] : null;
        const prevFirstImei = Array.isArray(prevFirstVariant?.imeis) ? prevFirstVariant.imeis[0] : null;
        const prevImei1 = getImeiVal(prevFirstImei);
        const prevImei2 = typeof prevFirstImei === "object" && prevFirstImei !== null ? String(prevFirstImei.imei2 || "").trim() : "";

        if (isInboundSold) {
            if (nextImei1 !== prevImei1 || nextImei2 !== prevImei2) {
                return res.status(400).send({
                    success: false,
                    message: "Cannot change inbound device IMEI because this exchange device has already been sold."
                });
            }
            if (Boolean(data.isPendingRepair)) {
                return res.status(400).send({
                    success: false,
                    message: "Cannot mark inbound device as pending repair because it has already been sold."
                });
            }
        }

        // Compare previous outbound store unit vs requested targetProduct
        const prevHadSale = Boolean(linkedSale && Array.isArray(linkedSale.items) && linkedSale.items.length > 0);
        const prevItem = prevHadSale ? linkedSale.items[0] : null;
        const prevProdIdStr = prevItem?.productId ? String(prevItem.productId) : "";
        const prevVarId = String(prevItem?.variantId || "").trim();
        const prevVarTitle = String(prevItem?.variantTitle || "").trim();
        const prevOutImeiObj = Array.isArray(prevItem?.imeis) ? prevItem.imeis[0] : null;
        const prevOutImei1 = getImeiVal(prevOutImeiObj);

        const nextHasTarget = Boolean(data.targetProduct && data.targetProduct.productId);
        const nextProdIdStr = nextHasTarget ? String(data.targetProduct.productId) : "";
        const nextVarId = nextHasTarget ? String(data.targetProduct.variantId || "").trim() : "";
        const nextBarcode = nextHasTarget ? String(data.targetProduct.barcode || "").trim() : "";
        const nextVarTitle = nextHasTarget ? String(data.targetProduct.variantTitle || "").trim() : "";
        const rawNextImei = nextHasTarget
            ? (data.targetProduct.selectedImei || (Array.isArray(data.targetProduct.imeis) ? data.targetProduct.imeis[0] : null))
            : null;
        const nextOutImei1 = getImeiVal(rawNextImei);

        const isSameStoreUnit =
            prevHadSale &&
            nextHasTarget &&
            prevProdIdStr === nextProdIdStr &&
            ((prevVarId && nextVarId && prevVarId === nextVarId) || (!prevVarId && prevVarTitle === nextVarTitle)) &&
            prevOutImei1 === nextOutImei1;

        if (nextImei1 && nextOutImei1 && nextImei1.toLowerCase() === nextOutImei1.toLowerCase()) {
            return res.status(400).send({
                success: false,
                message: "Customer exchange IMEI cannot be the same as the outbound store device IMEI."
            });
        }

        const prevStoreBasePrice = Number(linkedSale?.subtotal || existingExchange.exchangeDetails?.targetProduct?.mrp || 0);
        const prevDiscountType = String(linkedSale?.discountType || existingExchange.exchangeDetails?.targetProduct?.discountType || "flat");
        const prevDiscountVal = Number(linkedSale?.discountValue || existingExchange.exchangeDetails?.targetProduct?.discountValue || 0);

        // Preload target store product (and validate new store unit when changed) before computing authoritative pricing
        let targetProdId = null;
        let preloadedStoreProduct = null;
        let matchedTargetVariantIndex = -1;
        let requestedImeiObj = rawNextImei || null;
        let sameStoreProduct = null;

        if (!isSameStoreUnit && nextHasTarget) {
            if (!ObjectId.isValid(nextProdIdStr)) {
                return res.status(400).send({ success: false, message: "Invalid target store product ID" });
            }
            targetProdId = new ObjectId(nextProdIdStr);
            preloadedStoreProduct = await productCollection.findOne(
                { _id: targetProdId },
                { projection: { variants: 1, hasImei: 1, status: 1, name: 1, image: 1, images: 1, mrp: 1, retailPrice: 1, isExchange: 1, exchangeNo: 1, warranty: 1 } }
            );

            if (!preloadedStoreProduct || !Array.isArray(preloadedStoreProduct.variants)) {
                return res.status(404).send({ success: false, message: "Target store product not found" });
            }
            if (preloadedStoreProduct.status && preloadedStoreProduct.status !== "active") {
                return res.status(400).send({
                    success: false,
                    message: `Target store product "${preloadedStoreProduct.name || "Device"}" is currently ${preloadedStoreProduct.status} and cannot be exchanged.`
                });
            }

            matchedTargetVariantIndex = resolveStoreVariantIndex(preloadedStoreProduct, {
                variantId: nextVarId,
                barcode: nextBarcode,
                variantTitle: nextVarTitle
            });

            if (matchedTargetVariantIndex === -1) {
                return res.status(400).send({
                    success: false,
                    message: "Target store product variant could not be identified"
                });
            }

            const targetVariant = preloadedStoreProduct.variants[matchedTargetVariantIndex];
            const isRestoringSameVariant =
                prevHadSale &&
                prevProdIdStr === nextProdIdStr &&
                ((prevVarId && String(targetVariant.variantId || "").trim() === prevVarId) ||
                    (!prevVarId && String(targetVariant.title || "").trim() === prevVarTitle));

            const effectiveQty = (Number(targetVariant.quantity) || 0) + (isRestoringSameVariant ? Math.max(1, Number(prevItem?.quantity) || 1) : 0);
            if (effectiveQty <= 0) {
                return res.status(400).send({
                    success: false,
                    message: `${preloadedStoreProduct.name || "Target product"} (${targetVariant.title || "Standard"}) is out of stock`
                });
            }

            const variantImeis = Array.isArray(targetVariant.imeis) ? targetVariant.imeis : [];
            const effectiveImeis = isRestoringSameVariant && prevOutImeiObj && !variantImeis.some((im) => getImeiVal(im) === prevOutImei1)
                ? [...variantImeis, prevOutImeiObj]
                : variantImeis;

            if (nextOutImei1 && effectiveImeis.length > 0) {
                const foundImei = effectiveImeis.find((im) => getImeiVal(im) === nextOutImei1);
                if (!foundImei) {
                    return res.status(400).send({
                        success: false,
                        message: `Selected IMEI (${nextOutImei1}) is not available in stock for this variant`
                    });
                }
                requestedImeiObj = foundImei;
            }
        } else if (isSameStoreUnit && nextHasTarget && ObjectId.isValid(nextProdIdStr)) {
            sameStoreProduct = await productCollection.findOne(
                { _id: new ObjectId(nextProdIdStr) },
                { projection: { variants: 1, image: 1, images: 1, mrp: 1, retailPrice: 1, isExchange: 1, exchangeNo: 1 } }
            );
        }

        const matchedNewStoreVariant = !isSameStoreUnit && preloadedStoreProduct && matchedTargetVariantIndex !== -1
            ? preloadedStoreProduct.variants[matchedTargetVariantIndex]
            : null;
        const dbNewVariantMrp = Number(
            matchedNewStoreVariant?.mrp ??
            matchedNewStoreVariant?.retailPrice ??
            preloadedStoreProduct?.mrp ??
            preloadedStoreProduct?.retailPrice ??
            0
        ) || 0;
        const sameVariantIdx = isSameStoreUnit && sameStoreProduct
            ? resolveStoreVariantIndex(sameStoreProduct, {
                variantId: nextVarId || prevVarId,
                barcode: nextBarcode,
                variantTitle: nextVarTitle || prevVarTitle
            })
            : -1;
        const matchedSameStoreVariant = sameVariantIdx !== -1 ? sameStoreProduct?.variants?.[sameVariantIdx] : null;
        const dbSameVariantMrp = Number(
            matchedSameStoreVariant?.mrp ??
            matchedSameStoreVariant?.retailPrice ??
            sameStoreProduct?.mrp ??
            sameStoreProduct?.retailPrice ??
            0
        ) || 0;

        const storeBasePrice = nextHasTarget
            ? (isSameStoreUnit
                ? roundMoney(prevStoreBasePrice > 0 ? prevStoreBasePrice : (dbSameVariantMrp > 0 ? dbSameVariantMrp : Math.max(0, Number(data.settlementSummary?.storeBasePrice ?? data.targetProduct?.mrp ?? 0))))
                : roundMoney(dbNewVariantMrp > 0 ? dbNewVariantMrp : Math.max(0, Number(data.settlementSummary?.storeBasePrice ?? data.targetProduct?.mrp ?? 0))))
            : 0;
        const discountType = data.discountType === "percent" ? "percent" : "flat";
        const discountValue = nextHasTarget ? Math.max(0, Number(data.storeDiscount) || 0) : 0;
        const discountAmount = nextHasTarget
            ? roundMoney(
                discountType === "percent"
                    ? Math.min(storeBasePrice, (storeBasePrice * Math.min(100, discountValue)) / 100)
                    : Math.min(storeBasePrice, discountValue)
            )
            : 0;
        const storePrice = nextHasTarget ? roundMoney(Math.max(0, storeBasePrice - discountAmount)) : 0;

        // Financials
        const exchangeValue = roundMoney(Math.max(0, Number(data.exchangeValue) || 0));
        const repairCost = roundMoney(Math.max(0, Number(data.repairCost) || 0));
        const totalInvestment = roundMoney(exchangeValue + repairCost);

        if (hasOutboundReturn) {
            const pricingChanged =
                roundMoney(storeBasePrice) !== roundMoney(prevStoreBasePrice) ||
                discountType !== prevDiscountType ||
                roundMoney(discountValue) !== roundMoney(prevDiscountVal);
            if (!isSameStoreUnit || pricingChanged) {
                return res.status(400).send({
                    success: false,
                    message: "Cannot modify outbound store device or sale pricing because the linked sale already has a return."
                });
            }

            const prevExchangeValue = roundMoney(Number(existingExchange.subtotal ?? prevFirstVariant?.purchasePrice ?? 0));
            const prevInitialCustomerPaid = roundMoney(
                (Array.isArray(linkedSale?.payments) ? linkedSale.payments : [])
                    .filter((p) => !isExchangeSettlementEntry(p) && p?.method !== "Exchange")
                    .reduce((sum, p) => sum + (Number(p?.amount) || 0), 0)
            );
            const prevInitialShopPayout = roundMoney(
                (Array.isArray(existingExchange.payments) ? existingExchange.payments : [])
                    .filter((p) => !isExchangeSettlementEntry(p) && p?.method !== "Exchange")
                    .reduce((sum, p) => sum + (Number(p?.amount) || 0), 0)
            );
            const reqCustomerPaid = roundMoney(Math.max(0, Number(data.customerPaidAmount) || 0));
            const reqShopPayout = roundMoney(Math.max(0, Number(data.shopPayoutAmount) || 0));

            if (
                exchangeValue !== prevExchangeValue ||
                reqCustomerPaid !== prevInitialCustomerPaid ||
                reqShopPayout !== prevInitialShopPayout
            ) {
                return res.status(400).send({
                    success: false,
                    message: "Cannot modify valuation or settlement payments because the linked outbound sale already has a processed return."
                });
            }
            if (saleSettlementsChanged || purchaseSettlementsChanged) {
                return res.status(400).send({
                    success: false,
                    message: "Cannot modify recorded installments because the linked outbound sale already has a processed return."
                });
            }
        }

        const isPendingRepair = isInboundSold ? false : Boolean(data.isPendingRepair);
        const rawTargetResale = roundMoney(Math.max(0, Number(data.targetResalePrice) || 0));
        const isResalePriceSet = rawTargetResale > 0;
        const targetResalePrice = rawTargetResale > 0 ? rawTargetResale : (isPendingRepair ? 0 : exchangeValue);

        if (!isInboundSold && !isPendingRepair && targetResalePrice <= 0) {
            return res.status(400).send({
                success: false,
                message: "Please enter a valid Target Resale Price (> 0) for active stock."
            });
        }

        const isBuybackOnly = !nextHasTarget;
        const netDifference = isBuybackOnly ? roundMoney(-exchangeValue) : roundMoney(storePrice - exchangeValue);
        const isPayOut = !isBuybackOnly && netDifference < 0;
        const isPayIn = !isBuybackOnly && netDifference > 0;
        const optionId = isBuybackOnly ? 4 : (netDifference === 0 ? 1 : (isPayIn ? 2 : 3));
        const optionType = optionId === 1 ? "Exchange" : optionId === 2 ? "Pay-In" : optionId === 3 ? "Pay-Out" : "Purchase";

        // Validate compatibility with already-recorded due settlements
        if (saleSettledTotal > 0 && !isPayIn) {
            return res.status(400).send({
                success: false,
                message: "Cannot switch exchange type away from Pay-In because customer due settlements have already been recorded."
            });
        }
        if (saleSettledTotal > 0 && roundMoney(saleSettledTotal) > roundMoney(netDifference)) {
            return res.status(400).send({
                success: false,
                message: `Already-settled customer due (৳${saleSettledTotal.toLocaleString()}) exceeds the new customer due (৳${netDifference.toLocaleString()}).`
            });
        }

        const requiredShopCash = isBuybackOnly ? exchangeValue : (isPayOut ? roundMoney(Math.abs(netDifference)) : 0);
        if (purchaseSettledTotal > 0 && !(isPayOut || isBuybackOnly)) {
            return res.status(400).send({
                success: false,
                message: "Cannot switch exchange type because shop payout due settlements have already been recorded."
            });
        }
        if (purchaseSettledTotal > 0 && roundMoney(purchaseSettledTotal) > roundMoney(requiredShopCash)) {
            return res.status(400).send({
                success: false,
                message: `Already-settled shop payout (৳${purchaseSettledTotal.toLocaleString()}) exceeds the new shop payout obligation (৳${requiredShopCash.toLocaleString()}).`
            });
        }

        // 2. Execute inventory reconciliation if store unit changed
        let soldImei = isSameStoreUnit ? (prevOutImeiObj || rawNextImei) : null;
        let soldBaseCost = 0;
        let soldExtraCost = 0;
        let soldBatchCost = null;
        let soldBatchWarranty = null;
        let soldBatchInvoiceNo = "";
        let resolvedStoreProductForWarranty = isSameStoreUnit ? sameStoreProduct : null;
        if (isSameStoreUnit) {
            const prevSavedCost = Number(prevItem?.totalCost ?? prevItem?.costPrice);
            if (Number.isFinite(prevSavedCost) && prevSavedCost > 0) {
                soldBatchCost = Math.round(prevSavedCost);
                soldExtraCost = Math.round(Math.max(0, Number(prevItem?.totalExtraCost ?? prevItem?.extraUnitCost ?? 0) || 0));
                soldBaseCost = prevItem?.baseCostPrice !== undefined && prevItem?.baseCostPrice !== null
                    ? Math.round(Number(prevItem.baseCostPrice))
                    : Math.max(0, soldBatchCost - soldExtraCost);
            } else {
                soldBatchCost = await resolveStoreUnitFallbackCost(
                    purchaseCollection,
                    sameStoreProduct,
                    sameVariantIdx,
                    prevOutImei1,
                    getImeiVal
                );
                soldBaseCost = soldBatchCost;
                soldExtraCost = 0;
            }
        }

        if (!isSameStoreUnit) {
            if (prevHadSale) {
                await restoreSoldItemsToInventory(productCollection, linkedSale.items, now);
            }

            if (nextHasTarget && targetProdId && matchedTargetVariantIndex !== -1) {
                const storeProduct = await productCollection.findOne({ _id: targetProdId });
                resolvedStoreProductForWarranty = storeProduct;
                const updatedVariants = storeProduct.variants.map((v, vIdx) => {
                    if (vIdx !== matchedTargetVariantIndex) return v;

                    const newQty = Math.max(0, (Number(v.quantity) || 0) - 1);
                    const batches = Array.isArray(v.batches) ? v.batches : [];
                    let updatedBatches = batches;
                    const firstPositiveBatch = batches.find((b) => (Number(b.purchasePrice) || 0) > 0);
                    const fallbackBaseCost = Math.round(Number(firstPositiveBatch?.purchasePrice ?? v.purchasePrice ?? 0) || 0);
                    const fallbackVariantCost = firstPositiveBatch
                        ? getBatchFallbackUnitCost(firstPositiveBatch)
                        : fallbackBaseCost;

                    if (nextOutImei1) {
                        let imeiBatchIdx = batches.findIndex(
                            (b) => (Number(b.remainingQuantity) || 0) > 0 && Array.isArray(b.imeis) && b.imeis.some((im) => getImeiVal(im) === nextOutImei1)
                        );
                        if (imeiBatchIdx === -1) {
                            imeiBatchIdx = batches.findIndex(
                                (b) => Array.isArray(b.imeis) && b.imeis.some((im) => getImeiVal(im) === nextOutImei1)
                            );
                        }

                        if (imeiBatchIdx !== -1) {
                            updatedBatches = batches.map((batch, bIdx) => {
                                if (bIdx !== imeiBatchIdx) return batch;
                                const matchedInBatch = batch.imeis.find((im) => getImeiVal(im) === nextOutImei1);
                                soldImei = matchedInBatch || requestedImeiObj;
                                const step = deductBatchCost(batch, 1);
                                if (step.deducted > 0) {
                                    soldBaseCost = step.baseCost;
                                    soldExtraCost = step.extraCost;
                                    soldBatchCost = step.totalCost;
                                } else {
                                    soldBaseCost = Math.round(Number(batch.purchasePrice) || fallbackBaseCost);
                                    soldBatchCost = getBatchFallbackUnitCost(batch) || fallbackVariantCost;
                                    soldExtraCost = Math.max(0, soldBatchCost - soldBaseCost);
                                }
                                if (soldBatchWarranty === null && batch.warranty !== undefined && batch.warranty !== null) {
                                    soldBatchWarranty = Math.max(0, Math.round(Number(batch.warranty) || 0));
                                }
                                if (!soldBatchInvoiceNo && batch.invoiceNo) {
                                    soldBatchInvoiceNo = batch.invoiceNo;
                                }
                                return {
                                    ...batch,
                                    remainingQuantity: step.nextRemainingQuantity,
                                    ...(batch.remainingExtraCost !== undefined || batch.allocatedExtraCost !== undefined
                                        ? { remainingExtraCost: step.nextRemainingExtraCost }
                                        : {}),
                                    imeis: batch.imeis.filter((im) => getImeiVal(im) !== nextOutImei1)
                                };
                            });
                        } else {
                            let remainingToDeduct = 1;
                            updatedBatches = batches.map((batch) => {
                                if (remainingToDeduct <= 0) return batch;
                                const avail = Number(batch.remainingQuantity) || 0;
                                if (avail <= 0) return batch;
                                remainingToDeduct -= 1;
                                const step = deductBatchCost(batch, 1);
                                soldBaseCost = step.baseCost;
                                soldExtraCost = step.extraCost;
                                soldBatchCost = step.totalCost;
                                if (soldBatchWarranty === null && batch.warranty !== undefined && batch.warranty !== null) {
                                    soldBatchWarranty = Math.max(0, Math.round(Number(batch.warranty) || 0));
                                }
                                if (!soldBatchInvoiceNo && batch.invoiceNo) {
                                    soldBatchInvoiceNo = batch.invoiceNo;
                                }
                                return {
                                    ...batch,
                                    remainingQuantity: step.nextRemainingQuantity,
                                    ...(batch.remainingExtraCost !== undefined || batch.allocatedExtraCost !== undefined
                                        ? { remainingExtraCost: step.nextRemainingExtraCost }
                                        : {})
                                };
                            });
                            soldImei = requestedImeiObj;
                        }
                    } else {
                        let remainingToDeduct = 1;
                        updatedBatches = batches.map((batch) => {
                            if (remainingToDeduct <= 0) return batch;
                            const avail = Number(batch.remainingQuantity) || 0;
                            if (avail <= 0) return batch;
                            remainingToDeduct -= 1;
                            const step = deductBatchCost(batch, 1);
                            soldBaseCost = step.baseCost;
                            soldExtraCost = step.extraCost;
                            soldBatchCost = step.totalCost;
                            if (soldBatchWarranty === null && batch.warranty !== undefined && batch.warranty !== null) {
                                soldBatchWarranty = Math.max(0, Math.round(Number(batch.warranty) || 0));
                            }
                            if (!soldBatchInvoiceNo && batch.invoiceNo) {
                                soldBatchInvoiceNo = batch.invoiceNo;
                            }
                            if (Array.isArray(batch.imeis) && batch.imeis.length > 0 && !soldImei) {
                                soldImei = batch.imeis[0];
                                return {
                                    ...batch,
                                    remainingQuantity: step.nextRemainingQuantity,
                                    ...(batch.remainingExtraCost !== undefined || batch.allocatedExtraCost !== undefined
                                        ? { remainingExtraCost: step.nextRemainingExtraCost }
                                        : {}),
                                    imeis: batch.imeis.slice(1)
                                };
                            }
                            return {
                                ...batch,
                                remainingQuantity: step.nextRemainingQuantity,
                                ...(batch.remainingExtraCost !== undefined || batch.allocatedExtraCost !== undefined
                                    ? { remainingExtraCost: step.nextRemainingExtraCost }
                                    : {})
                            };
                        });
                    }

                    if (soldBatchCost === null) {
                        soldBaseCost = fallbackBaseCost;
                        soldBatchCost = fallbackVariantCost;
                        soldExtraCost = Math.max(0, soldBatchCost - soldBaseCost);
                    }

                    let updatedImeis = v.imeis;
                    if (soldImei && Array.isArray(v.imeis)) {
                        const sImei1 = getImeiVal(soldImei);
                        updatedImeis = v.imeis.filter((im) => getImeiVal(im) !== sImei1);
                    }

                    return {
                        ...v,
                        quantity: newQty,
                        batches: updatedBatches,
                        imeis: updatedImeis,
                        updatedAt: now
                    };
                });

                const totalStock = updatedVariants.reduce((sum, v) => sum + (Number(v.quantity) || 0), 0);
                await productCollection.updateOne(
                    { _id: targetProdId },
                    { $set: { variants: updatedVariants, quantity: totalStock, updatedAt: now } }
                );

                const repairAddon = Math.round(await resolveExchangeRepairAddon(purchaseCollection, storeProduct));
                soldExtraCost = Math.round(soldExtraCost + repairAddon);
                soldBatchCost = Math.round((Number(soldBatchCost) || 0) + repairAddon);
            }
        }

        // 3. Rebuild payment arrays while preserving & re-chaining existing due settlements
        const selectedCashMethod = String(data.paymentMethod || "Cash").trim() || "Cash";

        const initialCustomerPaid = isPayIn
            ? roundMoney(Math.min(Math.max(0, netDifference - saleSettledTotal), Math.max(0, Number(data.customerPaidAmount) || 0)))
            : 0;
        let runningSaleDue = isPayIn ? roundMoney(Math.max(0, netDifference - initialCustomerPaid)) : 0;
        const rechainedSaleSettlements = isPayIn
            ? activeSaleSettlements.map((entry) => {
                const amt = Number(entry.amount) || 0;
                runningSaleDue = roundMoney(Math.max(0, runningSaleDue - amt));
                return { ...entry, remainingDue: runningSaleDue };
            })
            : [];
        const totalCustomerPaid = roundMoney(initialCustomerPaid + saleSettledTotal);
        const exchangeAppliedToSale = nextHasTarget ? roundMoney(Math.min(storePrice, exchangeValue)) : 0;
        const salePaidAmount = nextHasTarget ? roundMoney(Math.min(storePrice, exchangeAppliedToSale + totalCustomerPaid)) : 0;
        const saleDueAmount = nextHasTarget ? roundMoney(Math.max(0, storePrice - salePaidAmount)) : 0;
        const salePaymentStatus = saleDueAmount <= 0 ? "paid" : (salePaidAmount > 0 ? "partial" : "due");
        const salePaymentMethod = totalCustomerPaid > 0
            ? `Split (Exchange + ${initialCustomerPaid > 0 ? selectedCashMethod : (rechainedSaleSettlements[0]?.method || selectedCashMethod)})`
            : "Exchange";

        const initialShopPayout = (isPayOut || isBuybackOnly)
            ? roundMoney(Math.min(Math.max(0, requiredShopCash - purchaseSettledTotal), Math.max(0, Number(data.shopPayoutAmount) || 0)))
            : 0;
        let runningPurchaseDue = (isPayOut || isBuybackOnly) ? roundMoney(Math.max(0, requiredShopCash - initialShopPayout)) : 0;
        const rechainedPurchaseSettlements = (isPayOut || isBuybackOnly)
            ? activePurchaseSettlements.map((entry) => {
                const amt = Number(entry.amount) || 0;
                runningPurchaseDue = roundMoney(Math.max(0, runningPurchaseDue - amt));
                return { ...entry, remainingDue: runningPurchaseDue };
            })
            : [];
        const totalShopPayout = roundMoney(initialShopPayout + purchaseSettledTotal);
        const purchasePaid = isBuybackOnly
            ? totalShopPayout
            : (isPayOut ? roundMoney(Math.min(exchangeValue, storePrice + totalShopPayout)) : exchangeValue);
        const purchaseDue = roundMoney(Math.max(0, exchangeValue - purchasePaid));
        const purchasePaymentStatus = purchaseDue <= 0 ? "paid" : (purchasePaid > 0 ? "partial" : "due");
        const resolvedPurchaseCashMethod = initialShopPayout > 0
            ? selectedCashMethod
            : (rechainedPurchaseSettlements[0]?.method || selectedCashMethod);
        const purchasePaymentMethod = isBuybackOnly
            ? (totalShopPayout > 0 ? resolvedPurchaseCashMethod : "")
            : (isPayOut && totalShopPayout > 0 ? `Split (Exchange + ${resolvedPurchaseCashMethod})` : "Exchange");

        const existingNonSettlementPurchase = (Array.isArray(existingExchange.payments) ? existingExchange.payments : [])
            .filter((p) => !isExchangeSettlementEntry(p));
        const purchasePayments = isBuybackOnly
            ? [
                ...(initialShopPayout > 0 ? [{
                    paymentId: existingNonSettlementPurchase[0]?.paymentId || generateExchangePaymentId(),
                    method: selectedCashMethod,
                    amount: initialShopPayout,
                    date: existingNonSettlementPurchase[0]?.date || existingExchange.createdAt || now,
                    note: "Cash paid to customer for device buyback"
                }] : []),
                ...rechainedPurchaseSettlements
            ]
            : [
                {
                    paymentId: existingNonSettlementPurchase[0]?.paymentId || generateExchangePaymentId(),
                    method: "Exchange",
                    amount: isPayOut ? storePrice : exchangeValue,
                    date: existingNonSettlementPurchase[0]?.date || existingExchange.createdAt || now,
                    note: `Exchange credit applied for ${productName}`
                },
                ...(isPayOut && initialShopPayout > 0 ? [{
                    paymentId: existingNonSettlementPurchase[1]?.paymentId || generateExchangePaymentId(),
                    method: selectedCashMethod,
                    amount: initialShopPayout,
                    date: existingNonSettlementPurchase[1]?.date || existingExchange.createdAt || now,
                    note: "Cash payout to customer for exchange balance"
                }] : []),
                ...rechainedPurchaseSettlements
            ];

        const existingNonSettlementSale = (Array.isArray(linkedSale?.payments) ? linkedSale.payments : [])
            .filter((p) => !isExchangeSettlementEntry(p));
        const salePayments = nextHasTarget
            ? [
                {
                    paymentId: existingNonSettlementSale[0]?.paymentId || generateExchangePaymentId(),
                    method: "Exchange",
                    amount: exchangeAppliedToSale,
                    date: existingNonSettlementSale[0]?.date || linkedSale?.createdAt || now,
                    note: `Exchange credit from ${productName}`
                },
                ...(initialCustomerPaid > 0 ? [{
                    paymentId: existingNonSettlementSale[1]?.paymentId || generateExchangePaymentId(),
                    method: selectedCashMethod,
                    amount: initialCustomerPaid,
                    date: existingNonSettlementSale[1]?.date || linkedSale?.createdAt || now,
                    note: `Customer pay-in (${selectedCashMethod})`
                }] : []),
                ...rechainedSaleSettlements
            ]
            : [];

        // 4. Normalize Customer KYC, Device Fields & Photos
        const customerName = String(data.sellerName || "").trim() || "Walk-In Customer";
        const customerPhone = String(data.sellerNumber || "").trim();
        const customerAddress = String(data.sellerAddress || "").trim();
        const customerNid = String(data.sellerNid || "").trim();
        const brand = String(data.brand || "").trim();
        const model = String(data.model || "").trim();
        const variantTitle = variantSpec.title;
        const physicalGrade = String(data.physicalGrade || "good").trim().toLowerCase();
        const batteryHealth = data.batteryHealth === null || data.batteryHealth === "" || data.batteryHealth === undefined
            ? null
            : Number(data.batteryHealth);
        const usedTime = String(data.usedTime || "").trim();
        const hasDeviceIssues = Boolean(data.hasDeviceIssues);
        const deviceIssuesDetails = hasDeviceIssues ? String(data.deviceIssuesDetails || "").trim() : "";
        const hasRepairHistory = Boolean(data.hasRepairHistory);
        const repairHistoryDetails = hasRepairHistory ? String(data.repairHistoryDetails || "").trim() : "";
        const accessories = {
            box: Boolean(data.accessories?.box),
            charger: Boolean(data.accessories?.charger),
            memo: Boolean(data.accessories?.memo)
        };
        const notes = typeof data.notes === "string" ? data.notes.trim() : "";
        const phonePhotos = Array.isArray(data.phonePhotos) ? data.phonePhotos.filter((p) => p?.url) : [];
        const normalizedImages = Array.isArray(data.images) && data.images.length > 0
            ? data.images.filter((p) => p?.url)
            : phonePhotos.map((p) => ({ url: p.url, publicId: p.publicId || "" }));

        const resolvedFullTargetImage = nextHasTarget
            ? (
                String(data.targetProduct?.image || "").trim() ||
                extractProductImage(isSameStoreUnit ? sameStoreProduct : preloadedStoreProduct) ||
                String(existingExchange.exchangeDetails?.targetProduct?.image || linkedSale?.items?.[0]?.image || "").trim()
            )
            : "";

        const normalizedTargetProduct = nextHasTarget
            ? {
                ...data.targetProduct,
                productId: data.targetProduct.productId,
                variantId: data.targetProduct.variantId || "",
                name: data.targetProduct.name || "",
                brand: data.targetProduct.brand || "",
                model: data.targetProduct.model || "",
                image: resolvedFullTargetImage,
                variantTitle: data.targetProduct.variantTitle || "Standard",
                mrp: storeBasePrice,
                discountType,
                discountValue,
                discountAmount,
                finalPrice: storePrice,
                price: storePrice,
                barcode: data.targetProduct.barcode || "",
                selectedImei: soldImei || null,
                imeis: soldImei ? [soldImei] : []
            }
            : null;

        const settlementSummary = {
            optionId,
            typeName: optionType,
            exchangeVal: exchangeValue,
            storeBasePrice,
            rawDiscount: discountValue,
            discountAmount,
            targetPrice: storePrice,
            hasStoreDevice: nextHasTarget,
            netDifference,
            customerDue: isPayIn ? netDifference : 0,
            shopRefund: isBuybackOnly ? exchangeValue : (isPayOut ? Math.abs(netDifference) : 0)
        };

        // 5. Persist purchaseCollection (exchange doc)
        const shouldSyncVariantStructure = variantSpec.hasStructuredSpecs || variantTitle === "Standard";
        const updatedPurchaseVariants = Array.isArray(existingExchange.variants) && existingExchange.variants.length > 0
            ? existingExchange.variants.map((v, idx) =>
                idx === 0
                    ? {
                        ...v,
                        title: variantTitle,
                        ...(shouldSyncVariantStructure ? {
                            combination: variantSpec.combination,
                            attributes: variantSpec.attributes
                        } : {}),
                        barcode: nextImei1 || v.variantId || existingExchange.exchangeNo,
                        purchasePrice: exchangeValue,
                        retailPrice: targetResalePrice,
                        mrp: targetResalePrice,
                        imeis: imeiList
                    }
                    : v
            )
            : existingExchange.variants;

        await purchaseCollection.updateOne(
            { _id: existingExchange._id },
            {
                $set: {
                    supplierName: customerName,
                    supplier: {
                        supplierId: existingExchange.supplier?.supplierId ?? null,
                        type: "customer",
                        name: customerName,
                        phone: customerPhone,
                        address: customerAddress,
                        nid: customerNid
                    },
                    productName,
                    hasImei,
                    totalImeis: imeiList.length,
                    variants: updatedPurchaseVariants,
                    subtotal: exchangeValue,
                    extraCost: repairCost,
                    totalCost: totalInvestment,
                    paidAmount: purchasePaid,
                    dueAmount: purchaseDue,
                    paymentStatus: purchasePaymentStatus,
                    paymentMethod: purchasePaymentMethod,
                    payments: purchasePayments,
                    notes,
                    exchangeDetails: {
                        ...(existingExchange.exchangeDetails || {}),
                        optionId,
                        optionType,
                        usedTime,
                        batteryHealth,
                        physicalGrade,
                        accessories,
                        hasRepairHistory,
                        repairHistoryDetails,
                        hasDeviceIssues,
                        deviceIssuesDetails,
                        repairCost,
                        isPendingRepair,
                        isResalePriceSet,
                        phonePhotos,
                        targetProduct: normalizedTargetProduct,
                        settlementSummary
                    },
                    updatedAt: now
                }
            }
        );

        // 6. Sync inbound product in productCollection
        if (inboundProduct) {
            const nextCategory = data.category
                ? (ObjectId.isValid(data.category) ? new ObjectId(data.category) : data.category)
                : inboundProduct.category;
            const nextProductStatus = isInboundSold
                ? inboundProduct.status
                : (isPendingRepair ? "pending_repair" : "active");

            const updatedProdVariants = Array.isArray(inboundProduct.variants)
                ? inboundProduct.variants.map((v, idx) => {
                    if (idx !== 0) return v;
                    const updatedBatches = Array.isArray(v.batches)
                        ? v.batches.map((b, bIdx) =>
                            bIdx === 0
                                ? {
                                    ...b,
                                    supplierName: customerName,
                                    purchasePrice: exchangeValue,
                                    imeis: imeiList
                                }
                                : b
                        )
                        : v.batches;
                    return {
                        ...v,
                        title: variantTitle,
                        ...(shouldSyncVariantStructure ? {
                            combination: variantSpec.combination,
                            attributes: variantSpec.attributes
                        } : {}),
                        barcode: nextImei1 || v.variantId || existingExchange.exchangeNo,
                        purchasePrice: exchangeValue,
                        retailPrice: targetResalePrice,
                        mrp: targetResalePrice,
                        imeis: imeiList,
                        batteryHealth,
                        physicalGrade,
                        batches: updatedBatches,
                        updatedAt: now
                    };
                })
                : inboundProduct.variants;

            await productCollection.updateOne(
                { _id: inboundProduct._id },
                {
                    $set: {
                        name: productName,
                        brand,
                        model,
                        category: nextCategory,
                        ...(shouldSyncVariantStructure ? {
                            productType: variantSpec.productType,
                            variantTypes: variantSpec.variantTypes,
                            variantAttributes: variantSpec.variantAttributes
                        } : {}),
                        hasImei,
                        status: nextProductStatus,
                        image: normalizedImages[0]?.url || "",
                        images: normalizedImages,
                        variants: updatedProdVariants,
                        updatedAt: now
                    }
                }
            );
        }

        // 7. Sync or create/delete linked outbound sale in salesCollection
        let saleInvoiceNo = linkedSale?.invoiceNo || null;

        if (nextHasTarget && !isBuybackOnly && normalizedTargetProduct) {
            const resolvedUnitCost = Math.round(Number(soldBatchCost) || 0);
            let resolvedTargetWarranty = 0;
            if (isSameStoreUnit && linkedSale?.items?.[0]?.warranty !== undefined && linkedSale?.items?.[0]?.warranty !== null) {
                resolvedTargetWarranty = Math.max(0, Math.round(Number(linkedSale.items[0].warranty) || 0));
            } else if (soldBatchWarranty !== null) {
                resolvedTargetWarranty = soldBatchWarranty;
            } else if (soldBatchInvoiceNo) {
                const matchedPur = await purchaseCollection.findOne(
                    {
                        invoiceNo: soldBatchInvoiceNo,
                        $or: [{ productId: targetProdId }, { productId: nextProdIdStr }]
                    },
                    { projection: { warranty: 1 } }
                );
                if (matchedPur && matchedPur.warranty !== undefined && matchedPur.warranty !== null) {
                    resolvedTargetWarranty = Math.max(0, Math.round(Number(matchedPur.warranty) || 0));
                } else if (resolvedStoreProductForWarranty?.warranty !== undefined && resolvedStoreProductForWarranty?.warranty !== null) {
                    resolvedTargetWarranty = Math.max(0, Math.round(Number(resolvedStoreProductForWarranty.warranty) || 0));
                }
            } else if (resolvedStoreProductForWarranty?.warranty !== undefined && resolvedStoreProductForWarranty?.warranty !== null) {
                resolvedTargetWarranty = Math.max(0, Math.round(Number(resolvedStoreProductForWarranty.warranty) || 0));
            } else if (targetProdId) {
                const fallbackPur = await purchaseCollection.findOne(
                    {
                        warranty: { $gt: 0 },
                        $or: [{ productId: targetProdId }, { productId: nextProdIdStr }]
                    },
                    { sort: { purchaseDate: -1, createdAt: -1 }, projection: { warranty: 1 } }
                );
                if (fallbackPur && Number(fallbackPur.warranty) > 0) {
                    resolvedTargetWarranty = Math.max(0, Math.round(Number(fallbackPur.warranty) || 0));
                }
            }

            const saleItemPayload = {
                productId: ObjectId.isValid(nextProdIdStr) ? new ObjectId(nextProdIdStr) : nextProdIdStr,
                variantId: nextVarId,
                name: normalizedTargetProduct.name,
                brand: normalizedTargetProduct.brand,
                model: normalizedTargetProduct.model,
                image: normalizedTargetProduct.image,
                variantTitle: normalizedTargetProduct.variantTitle,
                barcode: normalizedTargetProduct.barcode,
                priceType: "mrp",
                unitPrice: storeBasePrice,
                baseCostPrice: Math.round(soldBaseCost),
                totalBaseCost: Math.round(soldBaseCost),
                extraUnitCost: Math.round(soldExtraCost),
                totalExtraCost: Math.round(soldExtraCost),
                costPrice: resolvedUnitCost,
                totalCost: resolvedUnitCost,
                quantity: 1,
                total: storePrice,
                warranty: resolvedTargetWarranty,
                hasImei: Boolean(soldImei),
                imeis: soldImei ? [soldImei] : [],
                returnedQuantity: linkedSale?.items?.[0]?.returnedQuantity ?? 0,
                returnedImeis: linkedSale?.items?.[0]?.returnedImeis ?? [],
                returnStatus: linkedSale?.items?.[0]?.returnStatus ?? "none"
            };

            const exchangeDevicePayload = {
                productName,
                variantTitle,
                imei1: nextImei1,
                imei2: nextImei2,
                condition: "used",
                exchangeValue,
                purchaseInvoiceNo: existingExchange.exchangeNo || existingExchange.invoiceNo
            };

            if (linkedSale) {
                if (hasOutboundReturn) {
                    await salesCollection.updateOne(
                        { _id: linkedSale._id },
                        {
                            $set: {
                                customer: {
                                    name: customerName,
                                    phone: customerPhone,
                                    address: customerAddress,
                                    nid: customerNid
                                },
                                exchangeDevice: exchangeDevicePayload,
                                updatedAt: now
                            }
                        }
                    );
                } else {
                    const netSaleRev = Math.max(0, storePrice - (Number(linkedSale.refundAmount) || 0));
                    await salesCollection.updateOne(
                        { _id: linkedSale._id },
                        {
                            $set: {
                                customer: {
                                    name: customerName,
                                    phone: customerPhone,
                                    address: customerAddress,
                                    nid: customerNid
                                },
                                items: [saleItemPayload],
                                subtotal: storeBasePrice,
                                discountType,
                                discountValue,
                                discountAmount,
                                totalPayable: storePrice,
                                totalCost: resolvedUnitCost,
                                grossProfit: Math.round(netSaleRev - resolvedUnitCost),
                                exchangeCredit: exchangeValue,
                                cashPaid: totalCustomerPaid,
                                shopPayout: totalShopPayout,
                                exchangeDevice: exchangeDevicePayload,
                                paymentMethod: salePaymentMethod,
                                payments: salePayments,
                                paidAmount: salePaidAmount,
                                dueAmount: saleDueAmount,
                                paymentStatus: salePaymentStatus,
                                updatedAt: now
                            }
                        }
                    );
                }
            } else {
                saleInvoiceNo = generateExchangeCode("IN");
                while (await salesCollection.findOne({ invoiceNo: saleInvoiceNo }, { projection: { _id: 1 } })) {
                    saleInvoiceNo = generateExchangeCode("IN");
                }
                await salesCollection.insertOne({
                    invoiceNo: saleInvoiceNo,
                    isExchange: true,
                    saleType: "exchange",
                    exchangeNo: existingExchange.exchangeNo || existingExchange.invoiceNo,
                    exchangeId: existingExchange._id,
                    customer: {
                        name: customerName,
                        phone: customerPhone,
                        address: customerAddress,
                        nid: customerNid
                    },
                    items: [saleItemPayload],
                    subtotal: storeBasePrice,
                    discountType,
                    discountValue,
                    discountAmount,
                    deliveryFee: 0,
                    totalPayable: storePrice,
                    totalCost: resolvedUnitCost,
                    grossProfit: Math.round(storePrice - resolvedUnitCost),
                    exchangeCredit: exchangeValue,
                    cashPaid: totalCustomerPaid,
                    shopPayout: totalShopPayout,
                    exchangeDevice: exchangeDevicePayload,
                    paymentMethod: salePaymentMethod,
                    payments: salePayments,
                    paidAmount: salePaidAmount,
                    dueAmount: saleDueAmount,
                    paymentStatus: salePaymentStatus,
                    orderStatus: "completed",
                    returnStatus: "none",
                    refundAmount: 0,
                    returns: [],
                    saleDate: now,
                    createdAt: now,
                    updatedAt: now
                });
            }
        } else if (linkedSale) {
            await salesCollection.deleteOne({ _id: linkedSale._id });
            saleInvoiceNo = null;
        }

        res.send({
            success: true,
            message: "Exchange updated successfully!",
            exchangeId: existingExchange._id,
            exchangeNo: existingExchange.exchangeNo || existingExchange.invoiceNo,
            saleInvoiceNo
        });
    } catch (err) {
        console.error("Error in fullUpdateExchange:", err);
        res.status(500).send({ success: false, message: "Failed to update exchange", error: err.message });
    }
};

const deleteExchange = async (req, res) => {
    const { purchaseCollection, productCollection, salesCollection } = getCollections();

    try {
        const { id } = req.params;
        const trimmedId = String(id || "").trim();
        if (!trimmedId) {
            return res.status(400).send({ success: false, message: "Exchange identifier is required" });
        }

        const orIdMatch = [{ exchangeNo: trimmedId }, { invoiceNo: trimmedId }];
        if (ObjectId.isValid(trimmedId)) {
            orIdMatch.push({ _id: new ObjectId(trimmedId) });
        }

        const existingExchange = await purchaseCollection.findOne({
            $and: [baseExchangeMatch, { $or: orIdMatch }]
        });

        if (!existingExchange) {
            return res.status(404).send({ success: false, message: "Exchange record not found" });
        }

        const now = new Date();
        const inboundProductId = existingExchange.productId && ObjectId.isValid(existingExchange.productId)
            ? new ObjectId(existingExchange.productId)
            : null;

        // 1. Block deletion if the inbound exchange phone was already resold in another active sale
        if (inboundProductId) {
            const resaleDoc = await findActiveInboundResale(salesCollection, inboundProductId);
            if (resaleDoc) {
                return res.status(400).send({
                    success: false,
                    message: `Cannot delete exchange because the exchange device has already been sold (Sale #${resaleDoc.invoiceNo || resaleDoc._id}).`
                });
            }

            const inboundProd = await productCollection.findOne({ _id: inboundProductId });
            if (inboundProd && inboundProd.status === "sold") {
                return res.status(400).send({
                    success: false,
                    message: "Cannot delete exchange because the exchange device is marked as sold."
                });
            }
        }

        // 2. Check linked outbound sale (Options 1, 2, 3) & restore store product stock
        const linkedSale = await salesCollection.findOne({
            $or: [
                { exchangeId: existingExchange._id },
                { exchangeId: existingExchange._id.toString() },
                ...(existingExchange.exchangeNo ? [{ exchangeNo: existingExchange.exchangeNo }] : [])
            ]
        });

        if (linkedSale) {
            if (linkedSale.returnStatus && linkedSale.returnStatus !== "none") {
                return res.status(400).send({
                    success: false,
                    message: "Cannot delete exchange because its linked outbound sale already has a processed return."
                });
            }

            await restoreSoldItemsToInventory(productCollection, linkedSale.items, now);
            await salesCollection.deleteOne({ _id: linkedSale._id });
        }

        // 3. Delete the inbound exchange product created by this exchange
        if (inboundProductId) {
            await productCollection.deleteOne({ _id: inboundProductId, isExchange: true });
        }

        // 4. Delete the exchange record from purchaseCollection
        await purchaseCollection.deleteOne({ _id: existingExchange._id });

        res.send({
            success: true,
            message: "Exchange record deleted and inventory restored successfully."
        });
    } catch (err) {
        console.error("Error deleting exchange:", err);
        res.status(500).send({ success: false, message: "Failed to delete exchange record", error: err.message });
    }
};

module.exports = {
    getExchanges,
    getExchangeById,
    createExchange,
    updateExchange,
    fullUpdateExchange,
    deleteExchange
};
