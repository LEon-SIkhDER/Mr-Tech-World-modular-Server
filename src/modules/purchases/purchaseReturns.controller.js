const { ObjectId } = require('mongodb');
const crypto = require('crypto');
const { getCollections } = require('../../config/db');
const { generateReturnNo } = require('../../utils/idGenerators');
const { deductBatchCost } = require('../../utils/batchCost');
const {
    resolveDhakaBusinessDate,
    buildDhakaDateRange
} = require('../../utils/dateRange');

const roundMoney = (val) => Math.round((Number(val) || 0) * 100) / 100;

function formatDhakaDateStr(dateObj, timeZone = 'Asia/Dhaka') {
    try {
        return new Date(dateObj).toLocaleDateString('en-CA', { timeZone });
    } catch {
        return new Date().toISOString().slice(0, 10);
    }
}

async function generateUniquePurchaseWarrantyNo(returnCollection, localSet = new Set()) {
    const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    while (true) {
        let code = '';
        for (let i = 0; i < 5; i++) {
            code += chars[crypto.randomInt(0, chars.length)];
        }
        const candidate = `PRET-${code}`;
        if (localSet.has(candidate)) continue;
        const exists = await returnCollection.findOne(
            { returnNo: candidate },
            { projection: { _id: 1 } }
        );
        if (!exists) {
            localSet.add(candidate);
            return candidate;
        }
    }
}

function generateWarrantyDispatchNo() {
    const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    let code = '';
    for (let i = 0; i < 5; i++) {
        code += chars[crypto.randomInt(0, chars.length)];
    }
    return `SDISP-${code}`;
}

function resolveProductThumb(product) {
    if (!product) return '';
    if (typeof product.image === 'string' && product.image) return product.image;
    if (Array.isArray(product.images) && product.images.length > 0) {
        const first = product.images[0];
        return typeof first === 'object' && first !== null ? (first.url || '') : String(first || '');
    }
    return '';
}

const normalizeImeis = (list) =>
    (Array.isArray(list) ? list : [])
        .map((item) => {
            if (typeof item === 'string') {
                const trimmed = item.trim();
                return trimmed ? { imei1: trimmed, imei2: '' } : null;
            }
            if (item && typeof item === 'object') {
                const im1 = String(item.imei1 || item.imei || '').trim();
                const im2 = String(item.imei2 || '').trim();
                return im1 ? { imei1: im1, imei2: im2 } : null;
            }
            return null;
        })
        .filter(Boolean);

const calcTotalProductStock = (variants) =>
    (Array.isArray(variants) ? variants : []).reduce((sum, v) => sum + (Number(v.quantity) || 0), 0);

const isExchangePurchase = (p) =>
    Boolean(p && (p.isExchange === true || p.purchaseType === 'exchange'));

const getSupplierKeyAndMeta = (purchase) => {
    const snap = purchase?.supplier && typeof purchase.supplier === 'object' ? purchase.supplier : {};
    const rawSupId = purchase?.supplierId || snap.supplierId || null;
    const supplierIdStr = rawSupId ? rawSupId.toString() : '';
    const supplierIdObj = supplierIdStr && ObjectId.isValid(supplierIdStr) ? new ObjectId(supplierIdStr) : null;
    const supplierName = (
        (typeof purchase?.supplierName === 'string' ? purchase.supplierName : '') ||
        snap.name ||
        (typeof purchase?.supplier === 'string' ? purchase.supplier : '') ||
        'Wholesale Vendor'
    ).trim();

    const identityKey = supplierIdStr ? `id:${supplierIdStr}` : `name:${supplierName.toLowerCase()}`;

    return {
        identityKey,
        supplierIdStr,
        supplierIdObj,
        supplierName,
        phone: snap.phone || '',
        address: snap.address || ''
    };
};

const findProductVariantIndex = (productVariants, targetVar, isSimple) => {
    if (!Array.isArray(productVariants) || productVariants.length === 0) return -1;
    if (isSimple && productVariants.length === 1) return 0;

    const targetVariantId = String(targetVar?.variantId || '').trim();
    const targetTitle = String(targetVar?.title || '').trim().toLowerCase();
    const targetBarcode = String(targetVar?.barcode || '').trim().toLowerCase();

    return productVariants.findIndex((v) => {
        const vVariantId = String(v.variantId || '').trim();
        if (targetVariantId && vVariantId && targetVariantId === vVariantId) return true;
        const vTitle = String(v.title || '').trim().toLowerCase();
        if (targetTitle && vTitle) return targetTitle === vTitle;
        const vBarcode = String(v.barcode || '').trim().toLowerCase();
        return Boolean(targetBarcode && vBarcode && targetBarcode === vBarcode);
    });
};

const findMatchingBatchIndex = (batches, purchase, pVar) => {
    if (!Array.isArray(batches) || batches.length === 0) return -1;

    if (pVar?.batchId) {
        const byBatchId = batches.findIndex((b) => b.batchId === pVar.batchId);
        if (byBatchId !== -1) return byBatchId;
    }

    const oldInvoice = String(
        purchase?.invoiceNo || (purchase?.purchaseType === 'exchange' ? purchase?.exchangeNo : '') || ''
    )
        .trim()
        .toLowerCase();
    const oldSupId = purchase?.supplierId ? purchase.supplierId.toString() : '';
    const oldSupName = String(
        (typeof purchase?.supplierName === 'string' ? purchase.supplierName : '') ||
            purchase?.supplier?.name ||
            ''
    )
        .trim()
        .toLowerCase();
    const oldPrice = Number(pVar?.purchasePrice) || 0;
    const oldQty = Number(pVar?.quantity) || 0;
    const oldImeiSet = new Set(normalizeImeis(pVar?.imeis).map((x) => x.imei1.toLowerCase()));

    if (oldImeiSet.size > 0) {
        const byImei = batches.findIndex((b) => {
            const bImeis = normalizeImeis(b.imeis);
            return bImeis.some((x) => oldImeiSet.has(x.imei1.toLowerCase()));
        });
        if (byImei !== -1) return byImei;
    }

    const exact = batches.findIndex((b) => {
        const bInv = String(b.invoiceNo || '').trim().toLowerCase();
        const bSupId = b.supplierId ? b.supplierId.toString() : '';
        const bSupName = String(b.supplierName || '').trim().toLowerCase();
        const invMatch = oldInvoice ? bInv === oldInvoice : bInv === '';
        const supMatch =
            (oldSupId && bSupId === oldSupId) ||
            (oldSupName && bSupName === oldSupName) ||
            (!oldSupId && !oldSupName);
        return (
            invMatch &&
            supMatch &&
            Number(b.purchasePrice) === oldPrice &&
            Number(b.receivedQuantity) === oldQty
        );
    });
    if (exact !== -1) return exact;

    if (oldInvoice) {
        const byInv = batches.findIndex(
            (b) => String(b.invoiceNo || '').trim().toLowerCase() === oldInvoice
        );
        if (byInv !== -1) return byInv;
    }

    return batches.findIndex((b) => {
        const bSupId = b.supplierId ? b.supplierId.toString() : '';
        const bSupName = String(b.supplierName || '').trim().toLowerCase();
        const supMatch =
            (oldSupId && bSupId === oldSupId) ||
            (oldSupName && bSupName === oldSupName);
        return (
            supMatch &&
            Number(b.purchasePrice) === oldPrice &&
            Number(b.receivedQuantity) === oldQty
        );
    });
};

const computeReturnableVariantState = (purchase, pVar, product) => {
    const orderedQty = Math.max(0, Number(pVar?.quantity) || 0);
    const alreadyReturnedQty = Math.max(0, Number(pVar?.returnedQuantity) || 0);

    if (!product || !Array.isArray(product.variants)) {
        return {
            productVariantIndex: -1,
            batchIndex: -1,
            batch: null,
            orderedQty,
            alreadyReturnedQty,
            liveRemaining: 0,
            soldQty: 0,
            returnableQty: 0,
            availableImeis: []
        };
    }

    const isSimple =
        product.productType === 'simple' || purchase?.productType === 'simple';
    const pvIdx = findProductVariantIndex(product.variants, pVar, isSimple);
    if (pvIdx === -1) {
        return {
            productVariantIndex: -1,
            batchIndex: -1,
            batch: null,
            orderedQty,
            alreadyReturnedQty,
            liveRemaining: 0,
            soldQty: 0,
            returnableQty: 0,
            availableImeis: []
        };
    }

    const pv = product.variants[pvIdx];
    const batches = Array.isArray(pv.batches) ? pv.batches : [];
    const bIdx = findMatchingBatchIndex(batches, purchase, pVar);
    if (bIdx === -1) {
        return {
            productVariantIndex: pvIdx,
            batchIndex: -1,
            batch: null,
            orderedQty,
            alreadyReturnedQty,
            liveRemaining: 0,
            soldQty: 0,
            returnableQty: 0,
            availableImeis: []
        };
    }

    const batch = batches[bIdx];
    const liveRemaining = Math.max(0, Number(batch.remainingQuantity) || 0);
    const maxUnreturned = Math.max(0, orderedQty - alreadyReturnedQty);
    let returnableQty = Math.min(liveRemaining, maxUnreturned);
    const soldQty = Math.max(0, orderedQty - liveRemaining - alreadyReturnedQty);

    const pVarImeis = normalizeImeis(pVar?.imeis);
    const hasImeiTracking = Boolean(purchase?.hasImei || pVarImeis.length > 0);
    let availableImeis = [];

    if (hasImeiTracking) {
        const returnedSet = new Set(
            normalizeImeis(pVar?.returnedImeis).map((x) => x.imei1.toLowerCase())
        );
        const batchImeis = normalizeImeis(batch.imeis);
        const prodVarImeis = normalizeImeis(pv.imeis);
        const activePool = batchImeis.length > 0 ? batchImeis : prodVarImeis;
        const activeSet = new Set(activePool.map((x) => x.imei1.toLowerCase()));

        availableImeis = pVarImeis.filter((im) => {
            const key = im.imei1.toLowerCase();
            return !returnedSet.has(key) && activeSet.has(key);
        });
        returnableQty = Math.min(returnableQty, availableImeis.length);
    }

    return {
        productVariantIndex: pvIdx,
        batchIndex: bIdx,
        batch,
        orderedQty,
        alreadyReturnedQty,
        liveRemaining,
        soldQty,
        returnableQty,
        availableImeis
    };
};

const getReturnablePurchases = async (req, res) => {
    const { purchaseCollection, productCollection, supplierCollection } = getCollections();

    try {
        const { supplierId, purchaseId, onlyPurchase, search } = req.query;

        let focusedPurchase = null;
        if (purchaseId) {
            const pOrQuery = [{ invoiceNo: purchaseId }];
            if (ObjectId.isValid(purchaseId)) {
                pOrQuery.push({ _id: new ObjectId(purchaseId) });
            }
            focusedPurchase = await purchaseCollection.findOne({ $or: pOrQuery });
            if (!focusedPurchase) {
                return res.status(404).send({ message: 'Purchase record not found' });
            }
            if (isExchangePurchase(focusedPurchase)) {
                return res.status(400).send({
                    message: 'Exchange purchases cannot be returned to a supplier.'
                });
            }
        }

        const effectiveSupplierParam =
            (supplierId && String(supplierId).trim()) ||
            (focusedPurchase ? getSupplierKeyAndMeta(focusedPurchase).supplierIdStr : '') ||
            (focusedPurchase ? getSupplierKeyAndMeta(focusedPurchase).supplierName : '');

        if (!effectiveSupplierParam && !focusedPurchase) {
            return res.status(400).send({
                message: 'Either supplierId or purchaseId is required.'
            });
        }

        let supplierProfile = null;
        if (effectiveSupplierParam && ObjectId.isValid(effectiveSupplierParam)) {
            supplierProfile = await supplierCollection.findOne({
                _id: new ObjectId(effectiveSupplierParam)
            });
        }

        const baseFilter = {
            isExchange: { $ne: true },
            purchaseType: { $ne: 'exchange' },
            returnStatus: { $ne: 'full' }
        };

        let purchaseQuery;
        if (onlyPurchase === 'true' && focusedPurchase) {
            purchaseQuery = {
                ...baseFilter,
                _id: focusedPurchase._id
            };
        } else {
            const supOr = [];
            if (ObjectId.isValid(effectiveSupplierParam)) {
                supOr.push({ supplierId: effectiveSupplierParam });
                supOr.push({ supplierId: new ObjectId(effectiveSupplierParam) });
                supOr.push({ 'supplier.supplierId': effectiveSupplierParam });
                supOr.push({ 'supplier.supplierId': new ObjectId(effectiveSupplierParam) });
            }
            const nameForMatch = supplierProfile?.name || effectiveSupplierParam;
            if (nameForMatch && !ObjectId.isValid(nameForMatch)) {
                const escaped = nameForMatch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                const exactNameRegex = new RegExp(`^${escaped}$`, 'i');
                supOr.push({ supplierName: exactNameRegex });
                supOr.push({ 'supplier.name': exactNameRegex });
                supOr.push({ supplier: exactNameRegex });
            } else if (supplierProfile?.name) {
                const escaped = supplierProfile.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                const exactNameRegex = new RegExp(`^${escaped}$`, 'i');
                supOr.push({ supplierName: exactNameRegex });
                supOr.push({ 'supplier.name': exactNameRegex });
            }

            purchaseQuery =
                supOr.length > 0
                    ? { ...baseFilter, $or: supOr }
                    : { ...baseFilter, _id: focusedPurchase._id };
        }

        const rawPurchases = await purchaseCollection
            .find(purchaseQuery)
            .sort({ purchaseDate: -1, createdAt: -1 })
            .toArray();

        const uniqueProductIds = [
            ...new Set(
                rawPurchases
                    .map((p) => (p.productId ? p.productId.toString() : ''))
                    .filter((pid) => pid && ObjectId.isValid(pid))
            )
        ].map((pid) => new ObjectId(pid));

        const products =
            uniqueProductIds.length > 0
                ? await productCollection
                      .find(
                          { _id: { $in: uniqueProductIds } },
                          {
                              projection: {
                                  name: 1,
                                  brand: 1,
                                  productType: 1,
                                  hasImei: 1,
                                  image: 1,
                                  images: 1,
                                  variants: 1
                              }
                          }
                      )
                      .toArray()
                : [];

        const productMap = new Map(products.map((pr) => [pr._id.toString(), pr]));
        const searchClean = (search || '').trim().toLowerCase();
        const focusedIdStr = focusedPurchase ? focusedPurchase._id.toString() : null;

        const returnablePurchases = [];
        const returnableItems = [];

        for (const p of rawPurchases) {
            const pIdStr = p._id.toString();
            const prod = p.productId ? productMap.get(p.productId.toString()) : null;
            const pVariants = Array.isArray(p.variants) ? p.variants : [];
            const prodImage =
                prod?.images?.[0]?.url || prod?.images?.[0] || prod?.image || null;

            const purchaseItems = [];

            for (const v of pVariants) {
                const state = computeReturnableVariantState(p, v, prod);
                if (state.returnableQty <= 0) continue;

                const hasImei = Boolean(p.hasImei || normalizeImeis(v.imeis).length > 0);
                let filteredImeis = state.availableImeis;

                if (searchClean) {
                    const textMatch =
                        String(p.productName || prod?.name || '')
                            .toLowerCase()
                            .includes(searchClean) ||
                        String(p.invoiceNo || '')
                            .toLowerCase()
                            .includes(searchClean) ||
                        String(v.title || '')
                            .toLowerCase()
                            .includes(searchClean) ||
                        String(v.barcode || '')
                            .toLowerCase()
                            .includes(searchClean);

                    const imeiMatches = state.availableImeis.filter(
                        (im) =>
                            im.imei1.toLowerCase().includes(searchClean) ||
                            (im.imei2 && im.imei2.toLowerCase().includes(searchClean))
                    );

                    if (!textMatch && imeiMatches.length === 0) {
                        continue;
                    }
                    if (!textMatch && imeiMatches.length > 0) {
                        filteredImeis = imeiMatches;
                    }
                }

                const unitCost = roundMoney(
                    Number(v.purchasePrice) || Number(state.batch?.purchasePrice) || 0
                );

                const itemPayload = {
                    purchaseId: pIdStr,
                    invoiceNo: p.invoiceNo || '',
                    purchaseDate: p.purchaseDate || p.createdAt,
                    isFocusedPurchase: focusedIdStr ? pIdStr === focusedIdStr : false,
                    productId: p.productId ? p.productId.toString() : '',
                    productName: p.productName || prod?.name || 'Unnamed Product',
                    productBrand: prod?.brand || '',
                    productImage: prodImage,
                    variantId: v.variantId || '',
                    variantTitle:
                        v.title ||
                        (Array.isArray(v.combination) && v.combination.length > 0
                            ? v.combination.join(' / ')
                            : 'Standard'),
                    barcode: v.barcode || '',
                    batchId: state.batch?.batchId || v.batchId || '',
                    hasImei,
                    unitCost,
                    orderedQty: state.orderedQty,
                    alreadyReturnedQty: state.alreadyReturnedQty,
                    soldQty: state.soldQty,
                    returnableQty: hasImei ? filteredImeis.length : state.returnableQty,
                    availableImeis: filteredImeis,
                    purchaseDueAmount: roundMoney(Math.max(0, Number(p.dueAmount) || 0))
                };

                purchaseItems.push(itemPayload);
                returnableItems.push(itemPayload);
            }

            if (purchaseItems.length > 0) {
                returnablePurchases.push({
                    _id: pIdStr,
                    invoiceNo: p.invoiceNo || '',
                    purchaseDate: p.purchaseDate || p.createdAt,
                    productId: p.productId ? p.productId.toString() : '',
                    productName: p.productName || prod?.name || 'Unnamed Product',
                    totalCost: roundMoney(Number(p.totalCost) || 0),
                    paidAmount: roundMoney(Number(p.paidAmount) || 0),
                    dueAmount: roundMoney(Math.max(0, Number(p.dueAmount) || 0)),
                    paymentStatus: p.paymentStatus || 'paid',
                    returnStatus: p.returnStatus || 'none',
                    isFocusedPurchase: focusedIdStr ? pIdStr === focusedIdStr : false,
                    itemsCount: purchaseItems.length,
                    returnableUnits: purchaseItems.reduce(
                        (sum, it) => sum + it.returnableQty,
                        0
                    )
                });
            }
        }

        const sortFocusedFirst = (a, b) => {
            if (a.isFocusedPurchase !== b.isFocusedPurchase) {
                return a.isFocusedPurchase ? -1 : 1;
            }
            return new Date(b.purchaseDate || 0) - new Date(a.purchaseDate || 0);
        };

        returnablePurchases.sort(sortFocusedFirst);
        returnableItems.sort(sortFocusedFirst);

        const resolvedSupplier = supplierProfile
            ? {
                  _id: supplierProfile._id.toString(),
                  name: supplierProfile.name,
                  phone: supplierProfile.phone || '',
                  email: supplierProfile.email || '',
                  address: supplierProfile.address || ''
              }
            : focusedPurchase
              ? {
                    _id: getSupplierKeyAndMeta(focusedPurchase).supplierIdStr || null,
                    name: getSupplierKeyAndMeta(focusedPurchase).supplierName,
                    phone: getSupplierKeyAndMeta(focusedPurchase).phone,
                    address: getSupplierKeyAndMeta(focusedPurchase).address
                }
              : rawPurchases[0]
                ? {
                      _id: getSupplierKeyAndMeta(rawPurchases[0]).supplierIdStr || null,
                      name: getSupplierKeyAndMeta(rawPurchases[0]).supplierName,
                      phone: getSupplierKeyAndMeta(rawPurchases[0]).phone,
                      address: getSupplierKeyAndMeta(rawPurchases[0]).address
                  }
                : null;

        res.send({
            supplier: resolvedSupplier,
            focusedPurchaseId: focusedIdStr,
            summary: {
                totalReturnablePurchases: returnablePurchases.length,
                totalReturnableVariants: returnableItems.length,
                totalReturnableUnits: returnableItems.reduce(
                    (sum, it) => sum + it.returnableQty,
                    0
                ),
                totalReturnableValue: roundMoney(
                    returnableItems.reduce(
                        (sum, it) => sum + it.returnableQty * it.unitCost,
                        0
                    )
                )
            },
            purchases: returnablePurchases,
            items: returnableItems
        });
    } catch (err) {
        console.error('Error fetching returnable purchases:', err);
        res.status(500).send({
            message: 'Failed to fetch returnable purchase items',
            error: err.message
        });
    }
};

const createPurchaseReturn = async (req, res) => {
    const {
        purchaseCollection,
        productCollection,
        purchaseReturnCollection,
        returnCollection,
        supplierCollection
    } = getCollections();

    try {
        const body = req.body || {};
        const returnMode = String(body.returnMode || 'immediate').trim().toLowerCase() === 'warranty_claim'
            ? 'warranty_claim'
            : 'immediate';
        const dispatchNow = returnMode === 'warranty_claim' && body.dispatchNow === true;
        const submittedItems = Array.isArray(body.items) ? body.items : [];

        if (submittedItems.length === 0) {
            return res.status(400).send({
                message: 'Please select at least one item to return.'
            });
        }

        const uniquePurchaseIds = [];
        const seenPurchaseIdSet = new Set();
        for (const item of submittedItems) {
            const pId = String(item?.purchaseId || '').trim();
            if (!pId || !ObjectId.isValid(pId)) {
                return res.status(400).send({
                    message: 'Each return item must include a valid purchaseId.'
                });
            }
            if (!seenPurchaseIdSet.has(pId)) {
                seenPurchaseIdSet.add(pId);
                uniquePurchaseIds.push(new ObjectId(pId));
            }
        }

        const fetchedPurchases = await purchaseCollection
            .find({ _id: { $in: uniquePurchaseIds } })
            .toArray();

        if (fetchedPurchases.length !== uniquePurchaseIds.length) {
            return res.status(404).send({
                message: 'One or more referenced purchase records were not found.'
            });
        }

        const purchaseMap = new Map();
        let expectedSupplierKey = null;
        let primarySupplierMeta = null;

        for (const p of fetchedPurchases) {
            if (isExchangePurchase(p)) {
                return res.status(400).send({
                    message: `Exchange purchase (${p.invoiceNo || p._id}) cannot be returned to a supplier.`
                });
            }

            const supMeta = getSupplierKeyAndMeta(p);
            if (!expectedSupplierKey) {
                expectedSupplierKey = supMeta.identityKey;
                primarySupplierMeta = supMeta;
            } else if (supMeta.identityKey !== expectedSupplierKey) {
                return res.status(400).send({
                    message: 'All returned items in a single return slip must belong to the same supplier.'
                });
            }

            purchaseMap.set(p._id.toString(), p);
        }

        if (body.supplierId) {
            const reqSupId = String(body.supplierId).trim();
            if (
                primarySupplierMeta.supplierIdStr &&
                reqSupId !== primarySupplierMeta.supplierIdStr
            ) {
                return res.status(400).send({
                    message: 'Submitted supplierId does not match the selected purchase records.'
                });
            }
        }

        const uniqueProductIds = [];
        const seenProdIdSet = new Set();
        for (const p of fetchedPurchases) {
            const prodId = p.productId ? p.productId.toString() : '';
            if (!prodId || !ObjectId.isValid(prodId)) {
                return res.status(400).send({
                    message: `Purchase "${p.invoiceNo || p._id}" has no valid linked product.`
                });
            }
            if (!seenProdIdSet.has(prodId)) {
                seenProdIdSet.add(prodId);
                uniqueProductIds.push(new ObjectId(prodId));
            }
        }

        const fetchedProducts = await productCollection
            .find({ _id: { $in: uniqueProductIds } })
            .toArray();

        if (fetchedProducts.length !== uniqueProductIds.length) {
            return res.status(404).send({
                message: 'One or more linked products no longer exist in inventory.'
            });
        }

        const productMap = new Map(
            fetchedProducts.map((pr) => [pr._id.toString(), pr])
        );

        const seenSubmittedImeis = new Set();
        const validatedItems = [];
        const mutatedPurchaseIds = new Set();
        const mutatedProductIds = new Set();

        for (const rawItem of submittedItems) {
            const purchaseIdStr = String(rawItem.purchaseId).trim();
            const purchase = purchaseMap.get(purchaseIdStr);
            const productIdStr = purchase.productId.toString();
            const product = productMap.get(productIdStr);

            const pVariants = Array.isArray(purchase.variants) ? purchase.variants : [];
            const tVarId = String(rawItem.variantId || '').trim();
            const tBatchId = String(rawItem.batchId || '').trim();
            const tTitle = String(rawItem.variantTitle || rawItem.title || '')
                .trim()
                .toLowerCase();
            const tBarcode = String(rawItem.barcode || '').trim().toLowerCase();

            const pvIdxInPurchase = pVariants.findIndex((v) => {
                if (tVarId && String(v.variantId || '').trim() === tVarId) return true;
                if (tBatchId && String(v.batchId || '').trim() === tBatchId) return true;
                if (tTitle && String(v.title || '').trim().toLowerCase() === tTitle) return true;
                if (tBarcode && String(v.barcode || '').trim().toLowerCase() === tBarcode) return true;
                return pVariants.length === 1 && !tVarId && !tTitle && !tBarcode;
            });

            if (pvIdxInPurchase === -1) {
                return res.status(400).send({
                    message: `Variant not found in purchase "${purchase.invoiceNo || purchaseIdStr}".`
                });
            }

            const pVar = pVariants[pvIdxInPurchase];
            const state = computeReturnableVariantState(purchase, pVar, product);

            if (state.productVariantIndex === -1 || state.batchIndex === -1) {
                return res.status(400).send({
                    message: `Linked inventory batch for "${pVar.title || purchase.productName}" could not be located.`
                });
            }

            const hasImeiTracking = Boolean(
                purchase.hasImei || normalizeImeis(pVar.imeis).length > 0
            );

            let returnQty = 0;
            let canonicalImeis = [];

            if (hasImeiTracking) {
                const submittedImeis = normalizeImeis(rawItem.imeis);
                if (submittedImeis.length === 0) {
                    return res.status(400).send({
                        message: `Please select at least one IMEI to return for "${pVar.title || purchase.productName}".`
                    });
                }
                if (
                    rawItem.quantity !== undefined &&
                    rawItem.quantity !== null &&
                    Number(rawItem.quantity) !== submittedImeis.length
                ) {
                    return res.status(400).send({
                        message: `Quantity (${rawItem.quantity}) does not match selected IMEI count (${submittedImeis.length}) for "${pVar.title || purchase.productName}".`
                    });
                }

                const availableMap = new Map(
                    state.availableImeis.map((im) => [im.imei1.toLowerCase(), im])
                );

                for (const im of submittedImeis) {
                    const key = im.imei1.toLowerCase();
                    if (seenSubmittedImeis.has(key)) {
                        return res.status(400).send({
                            message: `Duplicate IMEI "${im.imei1}" in return request.`
                        });
                    }
                    const match = availableMap.get(key);
                    if (!match) {
                        return res.status(400).send({
                            message: `IMEI "${im.imei1}" is not available in stock for return (already sold, returned, or invalid).`
                        });
                    }
                    seenSubmittedImeis.add(key);
                    canonicalImeis.push(match);
                }

                returnQty = canonicalImeis.length;
            } else {
                const requestedQty = Number(rawItem.quantity);
                if (!Number.isInteger(requestedQty) || requestedQty <= 0) {
                    return res.status(400).send({
                        message: `Return quantity for "${pVar.title || purchase.productName}" must be a positive whole number.`
                    });
                }
                if (requestedQty > state.returnableQty) {
                    return res.status(400).send({
                        message: `Cannot return ${requestedQty} unit(s) of "${pVar.title || purchase.productName}". Only ${state.returnableQty} unsold unit(s) remain returnable.`
                    });
                }
                returnQty = requestedQty;
            }

            if (returnQty > state.returnableQty) {
                return res.status(400).send({
                    message: `Return quantity (${returnQty}) exceeds available batch stock (${state.returnableQty}) for "${pVar.title || purchase.productName}".`
                });
            }

            const unitCost = roundMoney(
                Number(pVar.purchasePrice) || Number(state.batch?.purchasePrice) || 0
            );
            const returnAmount = roundMoney(returnQty * unitCost);

            // Mutate in-memory working copy of product
            const prodVariant = product.variants[state.productVariantIndex];
            const prodBatch = prodVariant.batches[state.batchIndex];
            const returnedKeySet = new Set(
                canonicalImeis.map((im) => im.imei1.toLowerCase())
            );

            const batchDeduct = deductBatchCost(prodBatch, returnQty);
            // Warranty claim carries the unit's extra-cost share on the claim doc (expensed/restored on settle/undo).
            // Immediate return keeps legacy behavior: the extra pool stays on the batch for remaining units' COGS.
            const carriesExtraOnClaim = returnMode === 'warranty_claim';
            prodBatch.remainingQuantity = batchDeduct.nextRemainingQuantity;
            if (
                carriesExtraOnClaim &&
                (prodBatch.remainingExtraCost !== undefined || prodBatch.allocatedExtraCost !== undefined)
            ) {
                prodBatch.remainingExtraCost = batchDeduct.nextRemainingExtraCost;
            }
            if (prodBatch.remainingQuantity === 0 && (Number(prodBatch.remainingExtraCost) || 0) > 0) {
                prodBatch.remainingExtraCost = 0;
            }
            prodBatch.returnedQuantity =
                (Number(prodBatch.returnedQuantity) || 0) + returnQty;
            prodBatch.updatedAt = new Date();
            if (Array.isArray(prodBatch.imeis) && returnedKeySet.size > 0) {
                prodBatch.imeis = prodBatch.imeis.filter((bi) => {
                    const im1 =
                        typeof bi === 'object'
                            ? String(bi.imei1 || bi.imei || '').trim()
                            : String(bi || '').trim();
                    return !im1 || !returnedKeySet.has(im1.toLowerCase());
                });
            }

            prodVariant.quantity = Math.max(
                0,
                (Number(prodVariant.quantity) || 0) - returnQty
            );
            prodVariant.updatedAt = new Date();
            if (Array.isArray(prodVariant.imeis) && returnedKeySet.size > 0) {
                prodVariant.imeis = prodVariant.imeis.filter((vi) => {
                    const im1 =
                        typeof vi === 'object'
                            ? String(vi.imei1 || vi.imei || '').trim()
                            : String(vi || '').trim();
                    return !im1 || !returnedKeySet.has(im1.toLowerCase());
                });
            }

            product.quantity = calcTotalProductStock(product.variants);
            product.updatedAt = new Date();

            // Mutate in-memory working copy of purchase variant
            pVar.returnedQuantity = (Number(pVar.returnedQuantity) || 0) + returnQty;
            pVar.returnedImeis = [
                ...(Array.isArray(pVar.returnedImeis) ? pVar.returnedImeis : []),
                ...canonicalImeis
            ];

            mutatedPurchaseIds.add(purchaseIdStr);
            mutatedProductIds.add(productIdStr);

            const effectiveUnitCost = carriesExtraOnClaim && returnQty > 0 && batchDeduct.totalCost > 0
                ? Math.round(batchDeduct.totalCost / returnQty)
                : Math.round(unitCost);

            validatedItems.push({
                purchaseId: purchase._id,
                purchaseIdStr,
                invoiceNo: purchase.invoiceNo || '',
                productId: product._id,
                productName: purchase.productName || product.name || 'Unnamed Product',
                brand: product.brand || '',
                model: product.model || '',
                image: resolveProductThumb(product),
                variantId: pVar.variantId || prodVariant.variantId || '',
                variantTitle:
                    pVar.title ||
                    (Array.isArray(pVar.combination) && pVar.combination.length > 0
                        ? pVar.combination.join(' / ')
                        : 'Standard'),
                barcode: pVar.barcode || prodVariant.barcode || '',
                batchId: prodBatch.batchId || pVar.batchId || '',
                hasImei: hasImeiTracking,
                quantity: returnQty,
                imeis: canonicalImeis,
                unitCost,
                effectiveUnitCost,
                deductedExtraCost: carriesExtraOnClaim ? batchDeduct.extraCost : 0,
                returnAmount
            });
        }

        // All validation passed — compute return slip & per-purchase financial adjustments
        const now = new Date();
        const safeReturnDateObj = resolveDhakaBusinessDate(body.returnDate, now);
        const returnDate = safeReturnDateObj;

        const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
        const notes = typeof body.notes === 'string' ? body.notes.trim() : '';

        let supplierProfile = null;
        if (primarySupplierMeta.supplierIdObj) {
            supplierProfile = await supplierCollection.findOne({
                _id: primarySupplierMeta.supplierIdObj
            });
        }

        const resolvedSupplierId = primarySupplierMeta.supplierIdObj || null;
        const resolvedSupplierIdStr = resolvedSupplierId
            ? resolvedSupplierId.toString()
            : primarySupplierMeta.supplierIdStr || '';
        const resolvedSupplierName =
            supplierProfile?.name || primarySupplierMeta.supplierName || 'Wholesale Vendor';

        // Warranty Claim mode: store in unified `returns` collection (`pending_supplier_return` or `sent_to_supplier`)
        if (returnMode === 'warranty_claim') {
            const returnDateStr = formatDhakaDateStr(safeReturnDateObj);
            const localReturnNos = new Set();
            const groupReturnNo = await generateUniquePurchaseWarrantyNo(returnCollection, localReturnNos);
            const claimReason = reason || 'Pre-sale defective / warranty claim';

            const rawTotalSendCost = Number(body.totalSendingCost ?? body.sendingCost);
            const totalSendingCost = dispatchNow && Number.isFinite(rawTotalSendCost) && rawTotalSendCost > 0
                ? Math.round(rawTotalSendCost)
                : 0;
            const sentAt = dispatchNow ? resolveDhakaBusinessDate(body.sentDate || body.returnDate, now) : null;
            const sentDateStr = sentAt ? formatDhakaDateStr(sentAt) : '';
            const dispatchNo = dispatchNow ? generateWarrantyDispatchNo() : '';
            const cleanDispatchNote = String(body.dispatchNote || body.note || '').trim().slice(0, 500);

            let remSendPool = totalSendingCost;
            let remSendUnits = validatedItems.reduce((s, it) => s + it.quantity, 0);
            const claimDocsToInsert = [];

            for (let i = 0; i < validatedItems.length; i++) {
                const line = validatedItems[i];
                const retNo = i === 0
                    ? groupReturnNo
                    : await generateUniquePurchaseWarrantyNo(returnCollection, localReturnNos);

                let lineSendCost = 0;
                if (dispatchNow && remSendPool > 0 && remSendUnits > 0) {
                    lineSendCost = line.quantity >= remSendUnits
                        ? remSendPool
                        : Math.round((remSendPool * line.quantity) / remSendUnits);
                    remSendPool = Math.max(0, remSendPool - lineSendCost);
                    remSendUnits = Math.max(0, remSendUnits - line.quantity);
                }

                const unitPurchasePrice = Math.round(line.unitCost);
                const unitCostPrice = Math.round(line.effectiveUnitCost || line.unitCost);
                const returnedItemCost = Math.round(unitCostPrice * line.quantity);
                const status = dispatchNow ? 'sent_to_supplier' : 'pending_supplier_return';

                claimDocsToInsert.push({
                    returnNo: retNo,
                    groupReturnNo,
                    newReturnEngine: true,
                    sourceType: 'purchase_warranty',
                    saleId: null,
                    saleIdStr: '',
                    invoiceNo: line.invoiceNo || '',
                    purchaseId: line.purchaseId,
                    purchaseIdStr: line.purchaseIdStr,
                    purchaseInvoiceNo: line.invoiceNo || '',
                    batchId: line.batchId || '',
                    deductedExtraCost: Number(line.deductedExtraCost) || 0,
                    customer: null,
                    productId: line.productId,
                    productIdStr: line.productId.toString(),
                    productName: line.productName,
                    brand: line.brand,
                    model: line.model,
                    image: line.image,
                    variantId: line.variantId,
                    variantTitle: line.variantTitle,
                    barcode: line.barcode,
                    hasImei: line.hasImei,
                    quantity: line.quantity,
                    imeis: line.imeis,

                    customerAction: 'purchase_claim',
                    unitSoldPrice: 0,
                    soldSubtotal: 0,
                    refundAmount: 0,
                    refundCreditAmount: 0,
                    cashRefunded: 0,
                    dueAdjusted: 0,
                    refundMethod: 'Pending Supplier Settlement',
                    replacementImeis: [],
                    replacementCost: 0,

                    unitPurchasePrice,
                    unitCostPrice,
                    returnedItemCost,
                    initialRecoveredCost: returnedItemCost,
                    recoveredAssetCost: returnedItemCost,
                    returnProfitDelta: 0,
                    resolutionProfitDelta: 0,

                    supplierId: resolvedSupplierId,
                    supplierIdStr: resolvedSupplierIdStr,
                    supplierName: resolvedSupplierName,

                    isDamaged: true,
                    willReturnToSupplier: true,
                    disposition: 'pending_supplier_return',
                    status,
                    pendingQuantity: line.quantity,
                    pendingImeis: line.imeis,
                    sendingCost: lineSendCost,
                    remainingSendingCost: lineSendCost,
                    supplierDispatch: dispatchNow
                        ? {
                              dispatchNo,
                              sentAt,
                              sentDateStr,
                              sendingCost: lineSendCost,
                              batchTotalSendingCost: totalSendingCost,
                              batchItemsCount: validatedItems.length,
                              note: cleanDispatchNote,
                              supplierId: resolvedSupplierIdStr,
                              supplierName: resolvedSupplierName
                          }
                        : null,
                    supplierResolution: null,

                    reason: claimReason,
                    returnDate: safeReturnDateObj,
                    returnDateStr,
                    createdAt: now,
                    updatedAt: now
                });
            }

            // Update purchase variants' returned tracking & returnStatus (leave financials untouched until settled)
            for (const pIdStr of mutatedPurchaseIds) {
                const purchase = purchaseMap.get(pIdStr);
                const totalReturnedQty = purchase.variants.reduce(
                    (sum, v) => sum + (Number(v.returnedQuantity) || 0),
                    0
                );
                const totalOrderedQty =
                    Number(purchase.totalQuantity) ||
                    purchase.variants.reduce((sum, v) => sum + (Number(v.quantity) || 0), 0);

                purchase.returnStatus =
                    totalOrderedQty > 0 && totalReturnedQty >= totalOrderedQty
                        ? 'full'
                        : 'partial';
                purchase.updatedAt = now;
            }

            await Promise.all([
                ...Array.from(mutatedProductIds).map((prodIdStr) => {
                    const prod = productMap.get(prodIdStr);
                    return productCollection.updateOne(
                        { _id: new ObjectId(prodIdStr) },
                        {
                            $set: {
                                variants: prod.variants,
                                quantity: prod.quantity,
                                updatedAt: now
                            }
                        }
                    );
                }),
                ...Array.from(mutatedPurchaseIds).map((pIdStr) => {
                    const p = purchaseMap.get(pIdStr);
                    return purchaseCollection.updateOne(
                        { _id: new ObjectId(pIdStr) },
                        {
                            $set: {
                                variants: p.variants,
                                returnStatus: p.returnStatus,
                                updatedAt: now
                            }
                        }
                    );
                }),
                returnCollection.insertMany(claimDocsToInsert)
            ]);

            return res.status(201).send({
                success: true,
                returnMode: 'warranty_claim',
                message: dispatchNow
                    ? `Marked & sent to ${resolvedSupplierName} (${groupReturnNo} • ${dispatchNo})`
                    : `Moved to Pending Supplier Return (${groupReturnNo})`,
                returnRecords: claimDocsToInsert,
                updatedPurchaseIds: Array.from(mutatedPurchaseIds),
                updatedProductIds: Array.from(mutatedProductIds)
            });
        }

        const returnId = new ObjectId();
        const returnNo = await generateReturnNo();
        const settlementMethod =
            typeof body.settlementMethod === 'string' && body.settlementMethod.trim()
                ? body.settlementMethod.trim()
                : 'Cash';

        let totalDueAdjusted = 0;
        let totalCashRefunded = 0;
        let totalReturnValue = 0;
        let totalQuantity = 0;
        const purchaseSummaries = [];

        for (const pIdStr of mutatedPurchaseIds) {
            const purchase = purchaseMap.get(pIdStr);
            const lines = validatedItems.filter((it) => it.purchaseIdStr === pIdStr);

            const purchaseReturnQty = lines.reduce((sum, l) => sum + l.quantity, 0);
            const purchaseReturnValue = roundMoney(
                lines.reduce((sum, l) => sum + l.returnAmount, 0)
            );
            const previousDue = roundMoney(Math.max(0, Number(purchase.dueAmount) || 0));
            const dueAdjusted = roundMoney(Math.min(previousDue, purchaseReturnValue));
            const cashRefunded = roundMoney(
                Math.max(0, purchaseReturnValue - dueAdjusted)
            );
            const newDueAmount = roundMoney(Math.max(0, previousDue - dueAdjusted));
            const newRefundAmount = roundMoney(
                (Number(purchase.refundAmount) || 0) + purchaseReturnValue
            );
            const newDueAdjustedTotal = roundMoney(
                (Number(purchase.dueAdjusted) || 0) + dueAdjusted
            );
            const newCashRefundedTotal = roundMoney(
                (Number(purchase.cashRefunded) || 0) + cashRefunded
            );

            const totalReturnedQty = purchase.variants.reduce(
                (sum, v) => sum + (Number(v.returnedQuantity) || 0),
                0
            );
            const totalOrderedQty =
                Number(purchase.totalQuantity) ||
                purchase.variants.reduce((sum, v) => sum + (Number(v.quantity) || 0), 0);

            const returnStatus =
                totalOrderedQty > 0 && totalReturnedQty >= totalOrderedQty
                    ? 'full'
                    : 'partial';
            const paidAmount = roundMoney(Number(purchase.paidAmount) || 0);
            const paymentStatus =
                newDueAmount <= 0 ? 'paid' : paidAmount > 0 ? 'partial' : 'due';

            const newReturnEntries = lines.map((line) => ({
                returnId,
                returnNo,
                date: safeReturnDateObj,
                variantId: line.variantId,
                variantTitle: line.variantTitle,
                batchId: line.batchId,
                quantity: line.quantity,
                imeis: line.imeis,
                unitCost: line.unitCost,
                returnAmount: line.returnAmount,
                refundAmount: line.returnAmount,
                settlementMethod,
                reason: reason || 'Supplier return'
            }));

            purchase.returns = [
                ...(Array.isArray(purchase.returns) ? purchase.returns : []),
                ...newReturnEntries
            ];
            purchase.returnStatus = returnStatus;
            purchase.refundAmount = newRefundAmount;
            purchase.dueAdjusted = newDueAdjustedTotal;
            purchase.cashRefunded = newCashRefundedTotal;
            purchase.dueAmount = newDueAmount;
            purchase.paymentStatus = paymentStatus;
            purchase.updatedAt = now;

            totalDueAdjusted = roundMoney(totalDueAdjusted + dueAdjusted);
            totalCashRefunded = roundMoney(totalCashRefunded + cashRefunded);
            totalReturnValue = roundMoney(totalReturnValue + purchaseReturnValue);
            totalQuantity += purchaseReturnQty;

            purchaseSummaries.push({
                purchaseId: purchase._id,
                invoiceNo: purchase.invoiceNo || '',
                productName: purchase.productName || '',
                returnedQuantity: purchaseReturnQty,
                returnValue: purchaseReturnValue,
                dueAdjusted,
                cashRefunded,
                remainingDue: newDueAmount,
                returnStatus
            });
        }

        const purchaseReturnDoc = {
            _id: returnId,
            returnNo,
            supplierId: primarySupplierMeta.supplierIdObj || null,
            supplierName: supplierProfile?.name || primarySupplierMeta.supplierName,
            supplier: {
                supplierId: primarySupplierMeta.supplierIdObj || null,
                name: supplierProfile?.name || primarySupplierMeta.supplierName,
                phone: supplierProfile?.phone || primarySupplierMeta.phone || '',
                address: supplierProfile?.address || primarySupplierMeta.address || ''
            },
            returnDate,
            reason,
            notes,
            settlementMethod,
            items: validatedItems.map(({ purchaseIdStr, ...rest }) => rest),
            purchaseSummaries,
            totalQuantity,
            totalReturnValue,
            dueAdjusted: totalDueAdjusted,
            cashRefunded: totalCashRefunded,
            createdAt: now,
            updatedAt: now
        };

        // Persist all changes
        await Promise.all([
            ...Array.from(mutatedProductIds).map((prodIdStr) => {
                const prod = productMap.get(prodIdStr);
                return productCollection.updateOne(
                    { _id: new ObjectId(prodIdStr) },
                    {
                        $set: {
                            variants: prod.variants,
                            quantity: prod.quantity,
                            updatedAt: now
                        }
                    }
                );
            }),
            ...Array.from(mutatedPurchaseIds).map((pIdStr) => {
                const p = purchaseMap.get(pIdStr);
                return purchaseCollection.updateOne(
                    { _id: new ObjectId(pIdStr) },
                    {
                        $set: {
                            variants: p.variants,
                            returns: p.returns,
                            returnStatus: p.returnStatus,
                            refundAmount: p.refundAmount,
                            dueAdjusted: p.dueAdjusted,
                            cashRefunded: p.cashRefunded,
                            dueAmount: p.dueAmount,
                            paymentStatus: p.paymentStatus,
                            updatedAt: now
                        }
                    }
                );
            }),
            purchaseReturnCollection.insertOne(purchaseReturnDoc)
        ]);

        res.status(201).send({
            success: true,
            message: 'Purchase return processed successfully',
            purchaseReturn: purchaseReturnDoc,
            updatedPurchaseIds: Array.from(mutatedPurchaseIds),
            updatedProductIds: Array.from(mutatedProductIds)
        });
    } catch (err) {
        console.error('Error creating purchase return:', err);
        res.status(500).send({
            message: 'Failed to process purchase return',
            error: err.message
        });
    }
};

const getPurchaseReturns = async (req, res) => {
    const { purchaseReturnCollection } = getCollections();

    try {
        const { supplierId, purchaseId, search, startDate, endDate, page, limit } = req.query;
        const andConditions = [];

        if (supplierId && supplierId !== 'all') {
            const supOr = [];
            if (ObjectId.isValid(supplierId)) {
                supOr.push({ supplierId: new ObjectId(supplierId) });
                supOr.push({ supplierId });
            } else {
                const escaped = String(supplierId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                supOr.push({ supplierName: new RegExp(`^${escaped}$`, 'i') });
            }
            andConditions.push({ $or: supOr });
        }

        if (purchaseId) {
            const pOr = [{ 'items.invoiceNo': purchaseId }];
            if (ObjectId.isValid(purchaseId)) {
                pOr.push({ 'items.purchaseId': new ObjectId(purchaseId) });
                pOr.push({ 'purchaseSummaries.purchaseId': new ObjectId(purchaseId) });
            }
            andConditions.push({ $or: pOr });
        }

        if (startDate || endDate) {
            const dateRange = buildDhakaDateRange(startDate, endDate);
            if (dateRange) {
                andConditions.push({ returnDate: dateRange });
            }
        }

        if (search && search.trim()) {
            const clean = search.trim();
            const regex = new RegExp(clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
            andConditions.push({
                $or: [
                    { returnNo: regex },
                    { supplierName: regex },
                    { reason: regex },
                    { 'items.productName': regex },
                    { 'items.variantTitle': regex },
                    { 'items.invoiceNo': regex },
                    { 'items.barcode': regex },
                    { 'items.imeis.imei1': regex },
                    { 'items.imeis.imei2': regex }
                ]
            });
        }

        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.max(1, Math.min(200, parseInt(limit, 10) || 20));
        const skipNum = (pageNum - 1) * limitNum;

        const matchStage = andConditions.length > 0 ? [{ $match: { $and: andConditions } }] : [];

        const pipeline = [
            ...matchStage,
            {
                $facet: {
                    summary: [
                        {
                            $group: {
                                _id: null,
                                totalReturns: { $sum: 1 },
                                totalQuantity: { $sum: { $ifNull: ['$totalQuantity', 0] } },
                                totalReturnValue: { $sum: { $ifNull: ['$totalReturnValue', 0] } },
                                totalDueAdjusted: { $sum: { $ifNull: ['$dueAdjusted', 0] } },
                                totalCashRefunded: { $sum: { $ifNull: ['$cashRefunded', 0] } }
                            }
                        },
                        {
                            $project: {
                                _id: 0,
                                totalReturns: 1,
                                totalQuantity: 1,
                                totalReturnValue: { $round: ['$totalReturnValue', 2] },
                                totalDueAdjusted: { $round: ['$totalDueAdjusted', 2] },
                                totalCashRefunded: { $round: ['$totalCashRefunded', 2] }
                            }
                        }
                    ],
                    returns: [
                        { $sort: { createdAt: -1 } },
                        { $skip: skipNum },
                        { $limit: limitNum }
                    ]
                }
            }
        ];

        const [result] = await purchaseReturnCollection.aggregate(pipeline).toArray();
        const summary = result?.summary?.[0] || {
            totalReturns: 0,
            totalQuantity: 0,
            totalReturnValue: 0,
            totalDueAdjusted: 0,
            totalCashRefunded: 0
        };
        const totalCount = summary.totalReturns;
        const totalPages = Math.ceil(totalCount / limitNum) || 1;

        res.send({
            returns: result?.returns || [],
            summary,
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
        console.error('Error fetching purchase returns:', err);
        res.status(500).send({
            message: 'Failed to fetch purchase returns',
            error: err.message
        });
    }
};

const getPurchaseReturnById = async (req, res) => {
    const { purchaseReturnCollection } = getCollections();

    try {
        const { id } = req.params;
        const orQuery = [{ returnNo: id }];
        if (ObjectId.isValid(id)) {
            orQuery.push({ _id: new ObjectId(id) });
        }

        const doc = await purchaseReturnCollection.findOne({ $or: orQuery });
        if (!doc) {
            return res.status(404).send({ message: 'Purchase return record not found' });
        }

        res.send(doc);
    } catch (err) {
        console.error('Error fetching purchase return details:', err);
        res.status(500).send({
            message: 'Failed to fetch purchase return details',
            error: err.message
        });
    }
};

module.exports = {
    getReturnablePurchases,
    createPurchaseReturn,
    getPurchaseReturns,
    getPurchaseReturnById
};
