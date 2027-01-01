const { ObjectId } = require('mongodb');
const crypto = require('crypto');
const { getCollections } = require('../../config/db');
const { deductBatchCost, getBatchFallbackUnitCost } = require('../../utils/batchCost');
const {
    normalizeImeiObj,
    getImeiLowerKey,
    findMatchingVariantIndex,
    restockVariantInventory
} = require('../../utils/restockInventory');
const { buildDhakaDateRange, resolveDhakaBusinessDate } = require('../../utils/dateRange');

const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

const ALLOWED_REFUND_METHODS = [
    'Cash',
    'bKash',
    'Nagad',
    'Card',
    'Rocket',
    'Bank Transfer',
    'Others'
];

const ALLOWED_SUPPLIER_METHODS = [
    'Cash',
    'Bank Transfer',
    'bKash',
    'Nagad',
    'Rocket',
    'Supplier Credit'
];

function formatDhakaDateStr(dateObj, timeZone = 'Asia/Dhaka') {
    try {
        return new Date(dateObj).toLocaleDateString('en-CA', { timeZone });
    } catch {
        return new Date().toISOString().slice(0, 10);
    }
}

async function generateUniqueSaleReturnNo(returnCollection, localSet = new Set()) {
    const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    while (true) {
        let code = '';
        for (let i = 0; i < 5; i++) {
            code += chars[crypto.randomInt(0, chars.length)];
        }
        const candidate = `SRET-${code}`;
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

function resolveProductImage(prod, saleItem) {
    if (saleItem?.image && typeof saleItem.image === 'string') return saleItem.image;
    if (!prod) return '';
    if (typeof prod.image === 'string' && prod.image) return prod.image;
    if (Array.isArray(prod.images) && prod.images.length > 0) {
        const first = prod.images[0];
        return typeof first === 'object' && first !== null ? (first.url || '') : String(first || '');
    }
    return '';
}

/**
 * Derives authoritative return & replacement state for a single sale item across multiple warranty claims.
 * Works identically for both new multi-return records and legacy sales where `replace` incremented `returnedQuantity`.
 */
function deriveSaleItemReturnSummary(saleItem, itemIdx, saleReturnsList = []) {
    const origQty = Math.max(1, Number(saleItem?.quantity) || 1);
    const origImeis = (Array.isArray(saleItem?.imeis) ? saleItem.imeis : [])
        .map(normalizeImeiObj)
        .filter(Boolean);

    const hasReturnsArr = Array.isArray(saleReturnsList) && saleReturnsList.length > 0;
    let netRefundedQty = 0;
    let replacedQty = 0;
    let allReturnedImeis = [];
    let allReplacementImeis = [];

    if (hasReturnsArr) {
        const sProdId = saleItem?.productId ? String(saleItem.productId) : '';
        const sVarId = String(saleItem?.variantId || '').trim();
        const sBarcode = String(saleItem?.barcode || '').trim().toLowerCase();

        for (const sr of saleReturnsList) {
            if (!sr) continue;
            const isRep = String(sr.customerAction || 'refund').toLowerCase() === 'replace';
            const srItems = Array.isArray(sr.items) ? sr.items : [];
            for (const li of srItems) {
                if (!li) continue;
                let matched = false;
                if (Number.isInteger(li.itemIndex)) {
                    matched = li.itemIndex === itemIdx;
                } else {
                    const sameProd = sProdId && String(li.productId || '') === sProdId;
                    const sameVar = sVarId && li.variantId && String(li.variantId).trim() === sVarId;
                    const sameBar = sBarcode && li.barcode && String(li.barcode).trim().toLowerCase() === sBarcode;
                    matched = Boolean(sameProd && (sameVar || sameBar || (!sVarId && !li.variantId)));
                }
                if (!matched) continue;

                const q = Math.max(0, Number(li.quantity) || 0);
                if (isRep) replacedQty += q;
                else netRefundedQty += q;

                const liImeis = (Array.isArray(li.imeis) ? li.imeis : [])
                    .map(normalizeImeiObj)
                    .filter(Boolean);
                allReturnedImeis.push(...liImeis);

                if (isRep) {
                    const liRepImeis = (Array.isArray(li.replacementImeis) ? li.replacementImeis : [])
                        .map(normalizeImeiObj)
                        .filter(Boolean);
                    allReplacementImeis.push(...liRepImeis);
                }
            }
        }

        // Legacy safeguard: if saleItem has IMEIs recorded directly that were missing from legacy sr.items
        if (allReturnedImeis.length === 0 && Array.isArray(saleItem?.returnedImeis) && saleItem.returnedImeis.length > 0) {
            allReturnedImeis = saleItem.returnedImeis.map(normalizeImeiObj).filter(Boolean);
        }
        if (allReplacementImeis.length === 0 && Array.isArray(saleItem?.replacementImeis) && saleItem.replacementImeis.length > 0) {
            allReplacementImeis = saleItem.replacementImeis.map(normalizeImeiObj).filter(Boolean);
        }
    } else {
        allReturnedImeis = (Array.isArray(saleItem?.returnedImeis) ? saleItem.returnedImeis : [])
            .map(normalizeImeiObj)
            .filter(Boolean);
        allReplacementImeis = (Array.isArray(saleItem?.replacementImeis) ? saleItem.replacementImeis : [])
            .map(normalizeImeiObj)
            .filter(Boolean);

        if (saleItem?.replacedQuantity !== undefined && saleItem?.replacedQuantity !== null) {
            replacedQty = Math.max(0, Number(saleItem.replacedQuantity) || 0);
            netRefundedQty = Math.max(0, Number(saleItem.returnedQuantity) || 0);
        } else if (String(saleItem?.lastCustomerAction || '').toLowerCase() === 'replace') {
            replacedQty = allReplacementImeis.length > 0
                ? allReplacementImeis.length
                : Math.max(0, Number(saleItem.returnedQuantity) || 0);
            netRefundedQty = Math.max(0, (Number(saleItem.returnedQuantity) || 0) - replacedQty);
        } else {
            replacedQty = allReplacementImeis.length;
            netRefundedQty = Math.max(0, Number(saleItem.returnedQuantity) || 0);
        }
    }

    const activeHeldQty = Math.max(0, origQty - netRefundedQty);

    const issuedSequence = [
        ...origImeis.map((im) => ({ ...im, isReplacementUnit: false, replacementRound: 0 })),
        ...allReplacementImeis.map((im, idx) => ({ ...im, isReplacementUnit: true, replacementRound: idx + 1 }))
    ];

    const remReturnedCounts = new Map();
    for (const ri of allReturnedImeis) {
        const key = getImeiLowerKey(ri);
        if (!key) continue;
        remReturnedCounts.set(key, (remReturnedCounts.get(key) || 0) + 1);
    }

    const issuedImeisWithStatus = issuedSequence.map((im) => {
        const key = getImeiLowerKey(im);
        const rem = key ? (remReturnedCounts.get(key) || 0) : 0;
        if (rem > 0) {
            remReturnedCounts.set(key, rem - 1);
            return { ...im, isAlreadyReturned: true };
        }
        return { ...im, isAlreadyReturned: false };
    });

    const activeHeldImeis = issuedImeisWithStatus
        .filter((x) => !x.isAlreadyReturned)
        .map(({ imei1, imei2 }) => ({ imei1, imei2 }));

    const itemReturnStatus =
        activeHeldQty <= 0
            ? 'fully_returned'
            : netRefundedQty > 0
              ? 'partial'
              : replacedQty > 0
                ? 'replaced'
                : 'none';

    return {
        origQty,
        netRefundedQty,
        replacedQty,
        activeHeldQty,
        allReturnedImeis,
        allReplacementImeis,
        issuedImeisWithStatus,
        activeHeldImeis,
        itemReturnStatus
    };
}

function deriveSaleOverallReturnStatus(saleItems = [], saleReturnsList = []) {
    if (!Array.isArray(saleItems) || saleItems.length === 0) return 'none';
    const summaries = saleItems.map((it, idx) => deriveSaleItemReturnSummary(it, idx, saleReturnsList));
    if (summaries.every((s) => s.activeHeldQty <= 0)) return 'fully_returned';
    if (summaries.some((s) => s.netRefundedQty > 0)) return 'partial';
    if (summaries.some((s) => s.replacedQty > 0) || (Array.isArray(saleReturnsList) && saleReturnsList.length > 0)) {
        return 'replaced';
    }
    return 'none';
}

/**
 * Resolves supplier, purchase invoice, base purchase price, and unit COGS for a sale item
 * (or a specific replacement unit being returned in a subsequent warranty claim).
 */
function resolveOriginBatchAndCost(saleItem, product, purchasesForProduct, returnedImeis = []) {
    const returnedImeiKeys = new Set(
        (Array.isArray(returnedImeis) ? returnedImeis : [])
            .map(getImeiLowerKey)
            .filter(Boolean)
    );
    const saleItemImeiKeys = new Set(
        (Array.isArray(saleItem?.imeis) ? saleItem.imeis : [])
            .map(getImeiLowerKey)
            .filter(Boolean)
    );
    const isReturningReplacementImei =
        returnedImeiKeys.size > 0 &&
        Array.from(returnedImeiKeys).some((k) => !saleItemImeiKeys.has(k));

    // Check recorded replacementUnitsMeta first when returning a previously replaced unit
    const repUnitsMeta = Array.isArray(saleItem?.replacementUnitsMeta) ? saleItem.replacementUnitsMeta : [];
    let matchedRepMeta = null;
    if (repUnitsMeta.length > 0) {
        if (returnedImeiKeys.size > 0) {
            for (let i = repUnitsMeta.length - 1; i >= 0; i--) {
                const m = repUnitsMeta[i];
                const mk = m?.imei1 ? String(m.imei1).trim().toLowerCase() : '';
                if (mk && returnedImeiKeys.has(mk)) {
                    matchedRepMeta = m;
                    break;
                }
            }
        } else if (saleItemImeiKeys.size === 0 && (Number(saleItem?.replacedQuantity) || 0) > 0) {
            matchedRepMeta = repUnitsMeta[repUnitsMeta.length - 1];
        }
    }

    const targetImeiKeys = returnedImeiKeys.size > 0 ? returnedImeiKeys : saleItemImeiKeys;

    let matchedVariant = null;
    if (product && Array.isArray(product.variants) && product.variants.length > 0) {
        const vIdx = findMatchingVariantIndex(product.variants, saleItem);
        matchedVariant = vIdx !== -1 ? product.variants[vIdx] : product.variants[0];
    }

    const batches = Array.isArray(matchedVariant?.batches) ? matchedVariant.batches : [];
    let matchedBatch = null;
    let matchedBatchByExactImei = false;

    // 1. Exact IMEI match in product batches
    if (targetImeiKeys.size > 0 && batches.length > 0) {
        matchedBatch = batches.find(
            (b) =>
                Array.isArray(b.imeis) &&
                b.imeis.some((bi) => targetImeiKeys.has(getImeiLowerKey(bi)))
        );
        if (matchedBatch) matchedBatchByExactImei = true;
    }

    // 2. Exact IMEI match in purchaseCollection (important because sold IMEIs were removed from batch.imeis!)
    let matchedPurchase = null;
    let matchedPurchaseVariant = null;
    let matchedPurchaseByExactImei = false;
    if (Array.isArray(purchasesForProduct) && purchasesForProduct.length > 0) {
        if (targetImeiKeys.size > 0) {
            for (const pur of purchasesForProduct) {
                const pVars = Array.isArray(pur.variants) ? pur.variants : [];
                const foundVar = pVars.find(
                    (pv) =>
                        Array.isArray(pv.imeis) &&
                        pv.imeis.some((pi) => targetImeiKeys.has(getImeiLowerKey(pi)))
                );
                if (foundVar) {
                    matchedPurchase = pur;
                    matchedPurchaseVariant = foundVar;
                    matchedPurchaseByExactImei = true;
                    break;
                }
            }
        }

        // Fallback: match purchase by saved supplierId / invoiceNo or barcode / variantId
        if (!matchedPurchase) {
            const sVarId = String(saleItem?.variantId || '').trim();
            const sBarcode = String(saleItem?.barcode || '').trim().toLowerCase();
            const sTitle = String(saleItem?.variantTitle || '').trim().toLowerCase();
            const targetBase = Number(matchedRepMeta?.unitPurchasePrice || saleItem?.baseCostPrice);

            for (const pur of purchasesForProduct) {
                if (pur.isExchange || pur.purchaseType === 'exchange') continue;
                const pVars = Array.isArray(pur.variants) ? pur.variants : [];
                const foundVar = pVars.find((pv) => {
                    const idHit = sVarId && String(pv.variantId || '').trim() === sVarId;
                    const barHit = sBarcode && String(pv.barcode || '').trim().toLowerCase() === sBarcode;
                    const titleHit = sTitle && String(pv.title || '').trim().toLowerCase() === sTitle;
                    const singleHit = pVars.length === 1 && (!matchedVariant || (product?.variants?.length || 0) <= 1);
                    return idHit || barHit || titleHit || singleHit;
                });
                if (foundVar) {
                    if (Number.isFinite(targetBase) && targetBase > 0 && Number(foundVar.purchasePrice) === targetBase) {
                        matchedPurchase = pur;
                        matchedPurchaseVariant = foundVar;
                        break;
                    }
                    if (!matchedPurchase) {
                        matchedPurchase = pur;
                        matchedPurchaseVariant = foundVar;
                    }
                }
            }
        }
    }

    // 3. Fallback batch match by baseCostPrice or latest non-return vendor batch
    if (!matchedBatch && batches.length > 0) {
        const targetBase = Number(matchedRepMeta?.unitPurchasePrice || saleItem?.baseCostPrice);
        if (Number.isFinite(targetBase) && targetBase > 0) {
            for (let i = batches.length - 1; i >= 0; i--) {
                const b = batches[i];
                if (b.supplierType !== 'return' && Number(b.purchasePrice) === targetBase) {
                    matchedBatch = b;
                    break;
                }
            }
        }
        if (!matchedBatch) {
            for (let i = batches.length - 1; i >= 0; i--) {
                if (batches[i].supplierType !== 'return' && (batches[i].supplierId || batches[i].supplierName)) {
                    matchedBatch = batches[i];
                    break;
                }
            }
        }
        if (!matchedBatch) {
            matchedBatch = batches[batches.length - 1];
        }
    }

    const preferReplacementOrigin = Boolean(
        matchedRepMeta || (isReturningReplacementImei && (matchedPurchaseByExactImei || matchedBatchByExactImei))
    );

    const rawSupId = preferReplacementOrigin
        ? (
              matchedRepMeta?.supplierId ||
              (matchedPurchaseByExactImei ? (matchedPurchase?.supplierId || matchedPurchase?.supplier?.supplierId) : null) ||
              (matchedBatchByExactImei ? matchedBatch?.supplierId : null) ||
              matchedPurchase?.supplierId ||
              matchedBatch?.supplierId ||
              saleItem?.supplierId ||
              null
          )
        : (
              saleItem?.supplierId ||
              matchedPurchase?.supplierId ||
              matchedPurchase?.supplier?.supplierId ||
              matchedBatch?.supplierId ||
              null
          );
    const supplierIdStr = rawSupId ? String(rawSupId).trim() : '';
    const supplierId = supplierIdStr && ObjectId.isValid(supplierIdStr) ? new ObjectId(supplierIdStr) : null;

    const supplierName = (
        preferReplacementOrigin
            ? (
                  matchedRepMeta?.supplierName ||
                  (matchedPurchaseByExactImei ? (matchedPurchase?.supplierName || matchedPurchase?.supplier?.name) : '') ||
                  (matchedBatchByExactImei ? matchedBatch?.supplierName : '') ||
                  matchedPurchase?.supplierName ||
                  matchedPurchase?.supplier?.name ||
                  saleItem?.supplierName ||
                  product?.supplierName ||
                  ''
              )
            : (
                  saleItem?.supplierName ||
                  matchedPurchase?.supplierName ||
                  matchedPurchase?.supplier?.name ||
                  (typeof matchedPurchase?.supplier === 'string' ? matchedPurchase.supplier : '') ||
                  (matchedBatch?.supplierType !== 'return' ? matchedBatch?.supplierName : '') ||
                  product?.supplierName ||
                  ''
              )
    ).trim();

    const purchaseId = matchedPurchase?._id || null;
    const purchaseInvoiceNo = String(
        preferReplacementOrigin
            ? (
                  matchedRepMeta?.invoiceNo ||
                  (matchedPurchaseByExactImei ? matchedPurchase?.invoiceNo : '') ||
                  (matchedBatchByExactImei ? matchedBatch?.invoiceNo : '') ||
                  matchedPurchase?.invoiceNo ||
                  saleItem?.purchaseInvoiceNo ||
                  ''
              )
            : (
                  saleItem?.purchaseInvoiceNo ||
                  matchedPurchase?.invoiceNo ||
                  (matchedBatch?.supplierType !== 'return' ? matchedBatch?.invoiceNo : '') ||
                  ''
              )
    ).trim();

    const origQty = Math.max(1, Number(saleItem?.quantity) || 1);

    let savedUnitBase = 0;
    let savedUnitCost = 0;

    if (preferReplacementOrigin) {
        savedUnitBase = Number(
            matchedRepMeta?.unitPurchasePrice ||
            (matchedPurchaseByExactImei ? matchedPurchaseVariant?.purchasePrice : 0) ||
            (matchedBatchByExactImei ? matchedBatch?.purchasePrice : 0) ||
            matchedPurchaseVariant?.purchasePrice ||
            matchedBatch?.purchasePrice ||
            saleItem?.baseCostPrice ||
            0
        );
        if (matchedRepMeta && Number(matchedRepMeta.unitCostPrice) > 0) {
            savedUnitCost = Math.round(Number(matchedRepMeta.unitCostPrice));
        } else if (matchedBatchByExactImei && matchedBatch) {
            savedUnitCost = getBatchFallbackUnitCost(matchedBatch);
        } else if (matchedPurchaseByExactImei && matchedPurchaseVariant) {
            const pQty = Math.max(1, Number(matchedPurchaseVariant.quantity) || 1);
            const pExtra = Math.round(
                (Number(matchedPurchaseVariant.allocatedExtraCost) || 0) +
                (Number(matchedPurchaseVariant.returnSendingExtraCost) || 0)
            );
            savedUnitCost = Math.round((Number(matchedPurchaseVariant.purchasePrice) || 0) + pExtra / pQty);
        } else if (savedUnitBase > 0) {
            savedUnitCost = Math.round(savedUnitBase);
        }
    }

    if (!savedUnitBase) {
        savedUnitBase =
            saleItem?.baseCostPrice !== undefined && Number(saleItem.baseCostPrice) > 0
                ? Number(saleItem.baseCostPrice)
                : Number(matchedPurchaseVariant?.purchasePrice || matchedBatch?.purchasePrice || 0);
    }

    if (!savedUnitCost) {
        if (saleItem?.costPrice !== undefined && saleItem?.costPrice !== null && Number.isFinite(Number(saleItem.costPrice)) && Number(saleItem.costPrice) > 0) {
            savedUnitCost = Math.round(Number(saleItem.costPrice));
        } else if (saleItem?.totalCost !== undefined && saleItem?.totalCost !== null && Number(saleItem.totalCost) > 0) {
            savedUnitCost = Math.round(Number(saleItem.totalCost) / origQty);
        } else if (matchedBatch) {
            savedUnitCost = getBatchFallbackUnitCost(matchedBatch);
        } else if (savedUnitBase > 0) {
            savedUnitCost = Math.round(savedUnitBase);
        }
    }

    const unitPurchasePrice = Math.round(savedUnitBase > 0 ? savedUnitBase : savedUnitCost);
    const unitCostPrice = Math.round(savedUnitCost > 0 ? savedUnitCost : unitPurchasePrice);

    return {
        matchedVariant,
        supplierId,
        supplierIdStr: supplierId ? supplierId.toString() : supplierIdStr,
        supplierName,
        purchaseId,
        purchaseInvoiceNo,
        unitPurchasePrice,
        unitCostPrice
    };
}

/**
 * Deducts replacement unit(s) from a product variant (FIFO or exact replacement IMEIs)
 * and returns { updatedVariant, totalCost, deductedUnitsMeta }.
 */
function deductReplacementFromVariant(variant, deductQty, replacementImeis = [], now = new Date()) {
    const cleanRepImeis = (Array.isArray(replacementImeis) ? replacementImeis : [])
        .map(normalizeImeiObj)
        .filter(Boolean);
    const repImeiSet = new Set(
        cleanRepImeis.map(getImeiLowerKey).filter(Boolean)
    );

    const filterImeis = (list) =>
        Array.isArray(list) && repImeiSet.size > 0
            ? list.filter((bi) => {
                  const im1 = typeof bi === 'object' ? String(bi.imei1 || '').trim().toLowerCase() : String(bi || '').trim().toLowerCase();
                  const im2 = typeof bi === 'object' ? String(bi.imei2 || '').trim().toLowerCase() : '';
                  return (!im1 || !repImeiSet.has(im1)) && (!im2 || !repImeiSet.has(im2));
              })
            : list;

    const firstPositiveBatch = (variant.batches || []).find((b) => (Number(b.purchasePrice) || 0) > 0);
    const fallbackEffectiveUnitCost = firstPositiveBatch
        ? getBatchFallbackUnitCost(firstPositiveBatch)
        : Math.round(Number(variant.purchasePrice ?? 0) || 0);
    const fallbackBaseUnitCost = Math.round(Number(firstPositiveBatch?.purchasePrice ?? variant.purchasePrice ?? 0) || 0);

    let qtyToDeduct = deductQty;
    let deductedQty = 0;
    let deductedTotalCost = 0;
    const workingBatches = (variant.batches || []).map((b) => ({ ...b }));
    const deductedUnitsMeta = [];
    const assignedImeiKeys = new Set();

    // Pass 1: exact IMEI batch deduction
    if (repImeiSet.size > 0) {
        for (let bIdx = 0; bIdx < workingBatches.length; bIdx++) {
            if (qtyToDeduct <= 0) break;
            const batch = workingBatches[bIdx];
            const available = Number(batch.remainingQuantity) || 0;
            if (available <= 0 || !Array.isArray(batch.imeis) || batch.imeis.length === 0) continue;

            const matchedBatchImeis = [];
            for (const bi of batch.imeis) {
                const norm = normalizeImeiObj(bi);
                if (!norm) continue;
                const k1 = norm.imei1.toLowerCase();
                const k2 = norm.imei2 ? norm.imei2.toLowerCase() : '';
                if ((k1 && repImeiSet.has(k1)) || (k2 && repImeiSet.has(k2))) {
                    matchedBatchImeis.push(norm);
                }
            }

            const matchedCount = matchedBatchImeis.length;
            if (matchedCount <= 0) continue;
            const step = deductBatchCost(batch, Math.min(matchedCount, qtyToDeduct));
            qtyToDeduct -= step.deducted;
            deductedQty += step.deducted;
            deductedTotalCost += step.totalCost;

            const uBase = Math.round(Number(batch.purchasePrice) || 0);
            const uTotal = step.deducted > 0 ? Math.round(step.totalCost / step.deducted) : uBase;
            for (let k = 0; k < step.deducted; k++) {
                const im = matchedBatchImeis[k];
                if (im?.imei1) assignedImeiKeys.add(im.imei1.toLowerCase());
                deductedUnitsMeta.push({
                    imei1: im?.imei1 || '',
                    unitPurchasePrice: uBase > 0 ? uBase : uTotal,
                    unitCostPrice: uTotal > 0 ? uTotal : uBase,
                    supplierId: batch.supplierId ? String(batch.supplierId) : '',
                    supplierName: batch.supplierName || '',
                    invoiceNo: batch.invoiceNo || ''
                });
            }

            workingBatches[bIdx] = {
                ...batch,
                remainingQuantity: step.nextRemainingQuantity,
                ...(batch.remainingExtraCost !== undefined || batch.allocatedExtraCost !== undefined
                    ? { remainingExtraCost: step.nextRemainingExtraCost }
                    : {}),
                imeis: filterImeis(batch.imeis)
            };
        }
    }

    const unassignedRepImeis = cleanRepImeis.filter((im) => !assignedImeiKeys.has(im.imei1.toLowerCase()));
    let unassignedCursor = 0;

    // Pass 2: FIFO batch deduction
    for (let bIdx = 0; bIdx < workingBatches.length; bIdx++) {
        const batch = workingBatches[bIdx];
        if (qtyToDeduct > 0) {
            const available = Number(batch.remainingQuantity) || 0;
            if (available > 0) {
                const step = deductBatchCost(batch, qtyToDeduct);
                qtyToDeduct -= step.deducted;
                deductedQty += step.deducted;
                deductedTotalCost += step.totalCost;

                const uBase = Math.round(Number(batch.purchasePrice) || 0);
                const uTotal = step.deducted > 0 ? Math.round(step.totalCost / step.deducted) : uBase;
                for (let k = 0; k < step.deducted; k++) {
                    const im = unassignedRepImeis[unassignedCursor] || null;
                    if (im) unassignedCursor += 1;
                    deductedUnitsMeta.push({
                        imei1: im?.imei1 || '',
                        unitPurchasePrice: uBase > 0 ? uBase : uTotal,
                        unitCostPrice: uTotal > 0 ? uTotal : uBase,
                        supplierId: batch.supplierId ? String(batch.supplierId) : '',
                        supplierName: batch.supplierName || '',
                        invoiceNo: batch.invoiceNo || ''
                    });
                }

                workingBatches[bIdx] = {
                    ...batch,
                    remainingQuantity: step.nextRemainingQuantity,
                    ...(batch.remainingExtraCost !== undefined || batch.allocatedExtraCost !== undefined
                        ? { remainingExtraCost: step.nextRemainingExtraCost }
                        : {}),
                    ...(batch.imeis !== undefined ? { imeis: filterImeis(batch.imeis) } : {})
                };
                continue;
            }
        }
        if (repImeiSet.size > 0 && Array.isArray(batch.imeis)) {
            workingBatches[bIdx] = {
                ...batch,
                imeis: filterImeis(batch.imeis)
            };
        }
    }

    const unbatched = Math.max(0, deductQty - deductedQty);
    for (let k = 0; k < unbatched; k++) {
        const im = unassignedRepImeis[unassignedCursor] || null;
        if (im) unassignedCursor += 1;
        deductedUnitsMeta.push({
            imei1: im?.imei1 || '',
            unitPurchasePrice: fallbackBaseUnitCost > 0 ? fallbackBaseUnitCost : fallbackEffectiveUnitCost,
            unitCostPrice: fallbackEffectiveUnitCost,
            supplierId: firstPositiveBatch?.supplierId ? String(firstPositiveBatch.supplierId) : '',
            supplierName: firstPositiveBatch?.supplierName || '',
            invoiceNo: firstPositiveBatch?.invoiceNo || ''
        });
    }

    const totalCost = Math.round(deductedTotalCost + unbatched * fallbackEffectiveUnitCost);

    return {
        updatedVariant: {
            ...variant,
            quantity: Math.max(0, (Number(variant.quantity) || 0) - deductQty),
            batches: workingBatches,
            imeis: filterImeis(variant.imeis),
            updatedAt: now
        },
        totalCost,
        deductedUnitsMeta
    };
}

/**
 * Recomputes a sale's effective totalCost and grossProfit across all 9 return cases.
 */
function computeSaleFinancialsAfterReturns(sale, allSaleReturns, productMap, purchasesByProductMap) {
    const items = Array.isArray(sale?.items) ? sale.items : [];
    const totalPayable = round2(Math.max(0, Number(sale?.totalPayable) || 0));
    const deliveryFee = round2(Math.max(0, Number(sale?.deliveryFee) || 0));
    const totalRefundCredit = round2(Math.max(0, Number(sale?.refundAmount) || 0));

    // Original cost of all sold items at the time of sale
    let originalSaleCost = 0;
    for (const it of items) {
        const origQty = Math.max(1, Number(it?.quantity) || 1);
        if (it?.totalCost !== undefined && it?.totalCost !== null && Number.isFinite(Number(it.totalCost))) {
            originalSaleCost += Math.round(Number(it.totalCost));
        } else if (it?.costPrice !== undefined && it?.costPrice !== null && Number.isFinite(Number(it.costPrice))) {
            originalSaleCost += Math.round(Number(it.costPrice) * origQty);
        } else {
            const pidStr = it?.productId ? String(it.productId) : '';
            const prod = pidStr ? productMap.get(pidStr) : null;
            const purs = pidStr ? (purchasesByProductMap.get(pidStr) || []) : [];
            const resolved = resolveOriginBatchAndCost(it, prod, purs, []);
            originalSaleCost += Math.round(resolved.unitCostPrice * origQty);
        }
    }

    let costAdjustments = 0;
    for (const ret of (Array.isArray(allSaleReturns) ? allSaleReturns : [])) {
        if (ret && ret.newReturnEngine === true) {
            const repCost = Math.round(Number(ret.replacementCost) || 0);
            const recCost = Math.round(Number(ret.recoveredAssetCost) || 0);
            costAdjustments += (repCost - recCost);
        } else if (ret) {
            // Legacy return record compatibility
            const legacyItems = Array.isArray(ret.items) ? ret.items : [];
            if (ret.restock !== false) {
                for (const li of legacyItems) {
                    const matchedSaleItem = items[li.itemIndex] || items.find((x) => String(x.productId) === String(li.productId));
                    const uCost = Number(matchedSaleItem?.costPrice) || 0;
                    costAdjustments -= Math.round(uCost * (Number(li.quantity) || 0));
                }
            }
        }
    }

    const netMerchRevenue = round2(Math.max(0, totalPayable - deliveryFee - totalRefundCredit));
    const effectiveTotalCost = Math.round(Math.max(0, originalSaleCost + costAdjustments));
    const grossProfit = Math.round(netMerchRevenue - effectiveTotalCost);

    return {
        originalSaleCost,
        effectiveTotalCost,
        grossProfit
    };
}

/**
 * GET /sales/:id/return-context
 * Provides live stock, available replacement IMEIs, and detected supplier/purchasePrice per sale item
 * so ReturnSaleModal can handle barcode/IMEI scanning, replacement unit selection, and supplier routing.
 */
const getSaleReturnContext = async (req, res) => {
    const { salesCollection, productCollection, purchaseCollection, supplierCollection } = getCollections();

    try {
        const id = String(req.params.id || '').trim();
        if (!id) {
            return res.status(400).send({ success: false, message: 'Sale ID is required' });
        }

        const query = ObjectId.isValid(id)
            ? { $or: [{ _id: new ObjectId(id) }, { invoiceNo: id }] }
            : { invoiceNo: id };

        const sale = await salesCollection.findOne(query);
        if (!sale) {
            return res.status(404).send({ success: false, message: 'Sale record not found' });
        }

        const saleItems = Array.isArray(sale.items) ? sale.items : [];
        const prodIdObjs = [
            ...new Set(
                saleItems
                    .map((it) => it?.productId)
                    .filter((pid) => pid && ObjectId.isValid(pid))
                    .map((pid) => String(pid))
            )
        ].map((pid) => new ObjectId(pid));

        const [products, purchases, suppliers] = await Promise.all([
            prodIdObjs.length > 0
                ? productCollection.find({ _id: { $in: prodIdObjs } }).toArray()
                : Promise.resolve([]),
            prodIdObjs.length > 0
                ? purchaseCollection
                      .find({
                          $or: [
                              { productId: { $in: prodIdObjs } },
                              { productId: { $in: prodIdObjs.map((x) => x.toString()) } }
                          ]
                      })
                      .sort({ createdAt: -1 })
                      .toArray()
                : Promise.resolve([]),
            supplierCollection.find({}, { projection: { name: 1, phone: 1 } }).sort({ name: 1 }).toArray()
        ]);

        const productMap = new Map(products.map((p) => [p._id.toString(), p]));
        const purchasesByProd = new Map();
        for (const pur of purchases) {
            const key = pur.productId ? String(pur.productId) : '';
            if (!key) continue;
            if (!purchasesByProd.has(key)) purchasesByProd.set(key, []);
            purchasesByProd.get(key).push(pur);
        }

        const itemContexts = saleItems.map((it, idx) => {
            const pidStr = it?.productId ? String(it.productId) : '';
            const prod = pidStr ? productMap.get(pidStr) : null;
            const purs = pidStr ? (purchasesByProd.get(pidStr) || []) : [];
            const itemSummary = deriveSaleItemReturnSummary(it, idx, sale.returns);
            const origin = resolveOriginBatchAndCost(it, prod, purs, itemSummary.activeHeldImeis);
            const variant = origin.matchedVariant;

            const availableStock = Math.max(0, Number(variant?.quantity) || 0);
            const availableReplacementImeis = (Array.isArray(variant?.imeis) ? variant.imeis : [])
                .map(normalizeImeiObj)
                .filter(Boolean);

            return {
                itemIndex: idx,
                productId: pidStr || null,
                variantId: variant?.variantId || it?.variantId || '',
                variantTitle: variant?.title || it?.variantTitle || 'Standard',
                barcode: variant?.barcode || it?.barcode || '',
                hasImei: Boolean(prod?.hasImei || itemSummary.issuedImeisWithStatus.length > 0),
                returnableQty: itemSummary.activeHeldQty,
                netRefundedQty: itemSummary.netRefundedQty,
                replacedQty: itemSummary.replacedQty,
                activeHeldImeis: itemSummary.activeHeldImeis,
                issuedImeis: itemSummary.issuedImeisWithStatus,
                availableStock,
                availableReplacementImeis,
                supplierId: origin.supplierIdStr || '',
                supplierName: origin.supplierName || '',
                unitPurchasePrice: origin.unitPurchasePrice,
                unitCostPrice: origin.unitCostPrice,
                purchaseInvoiceNo: origin.purchaseInvoiceNo
            };
        });

        res.send({
            success: true,
            saleId: sale._id,
            invoiceNo: sale.invoiceNo,
            items: itemContexts,
            suppliers
        });
    } catch (err) {
        console.error('Error fetching sale return context:', err);
        res.status(500).send({ success: false, message: 'Failed to load sale return context' });
    }
};

/**
 * POST /sales/:id/return
 * Full 9-case customer return & replacement engine storing records in `returns` collection.
 */
const processSaleReturn = async (req, res) => {
    const {
        salesCollection,
        productCollection,
        purchaseCollection,
        supplierCollection,
        returnCollection
    } = getCollections();

    try {
        const id = String(req.params.id || '').trim();
        if (!id) {
            return res.status(400).send({ success: false, message: 'Sale ID is required' });
        }

        const query = ObjectId.isValid(id)
            ? { $or: [{ _id: new ObjectId(id) }, { invoiceNo: id }] }
            : { invoiceNo: id };

        const sale = await salesCollection.findOne(query);
        if (!sale) {
            return res.status(404).send({ success: false, message: 'Sale record not found' });
        }

        if (String(sale.orderStatus || '').toLowerCase() === 'cancelled') {
            return res.status(400).send({ success: false, message: 'Cannot return a cancelled sale' });
        }

        if (sale.isExchange === true || String(sale.saleType || '').toLowerCase() === 'exchange') {
            return res.status(400).send({
                success: false,
                message: 'Exchange sales must be managed from the Exchange module'
            });
        }

        const saleItems = Array.isArray(sale.items) ? sale.items : [];
        if (saleItems.length === 0) {
            return res.status(400).send({ success: false, message: 'Sale has no items to return' });
        }

        const itemSummaries = saleItems.map((it, idx) =>
            deriveSaleItemReturnSummary(it, idx, sale.returns)
        );
        const allPermanentlyReturned = itemSummaries.every((s) => s.activeHeldQty <= 0);
        if (allPermanentlyReturned) {
            return res.status(400).send({
                success: false,
                message: 'All items in this sale have already been permanently returned'
            });
        }

        const reqItems = Array.isArray(req.body?.items) ? req.body.items : [];
        if (reqItems.length === 0) {
            return res.status(400).send({
                success: false,
                message: 'Please select at least one product to return'
            });
        }

        // Customer Action: 'refund' | 'replace'
        const customerAction = String(req.body?.customerAction || 'refund').trim().toLowerCase() === 'replace'
            ? 'replace'
            : 'refund';

        // Damage Disposition:
        // - 'pending_supplier_return' (Checkbox 1: damaged & will return to supplier)
        // - 'damaged_loss'            (Checkbox 2: damaged & will NOT return to supplier)
        // - 'restocked'               (Neither checkbox: healthy direct resellable stock)
        let disposition = String(req.body?.disposition || '').trim().toLowerCase();
        if (!['restocked', 'pending_supplier_return', 'damaged_loss'].includes(disposition)) {
            if (req.body?.markDamagedReturnToSupplier === true) {
                disposition = 'pending_supplier_return';
            } else if (req.body?.markDamagedNoSupplierReturn === true) {
                disposition = 'damaged_loss';
            } else if (req.body?.restock === false) {
                disposition = 'damaged_loss';
            } else {
                disposition = 'restocked';
            }
        }

        const isDamaged = disposition !== 'restocked';
        const willReturnToSupplier = disposition === 'pending_supplier_return';

        // Preload referenced products, purchases, and optional override supplier
        const prodIdStrings = [
            ...new Set(
                saleItems
                    .map((it) => it?.productId)
                    .filter((pid) => pid && ObjectId.isValid(pid))
                    .map((pid) => String(pid))
            )
        ];
        const prodIdObjs = prodIdStrings.map((pid) => new ObjectId(pid));

        const overrideSupplierIdRaw = String(req.body?.supplierId || '').trim();
        let overrideSupplierDoc = null;
        if (overrideSupplierIdRaw && ObjectId.isValid(overrideSupplierIdRaw)) {
            overrideSupplierDoc = await supplierCollection.findOne({ _id: new ObjectId(overrideSupplierIdRaw) });
        }

        const [fetchedProducts, fetchedPurchases] = await Promise.all([
            prodIdObjs.length > 0
                ? productCollection.find({ _id: { $in: prodIdObjs } }).toArray()
                : Promise.resolve([]),
            prodIdObjs.length > 0
                ? purchaseCollection
                      .find({
                          $or: [
                              { productId: { $in: prodIdObjs } },
                              { productId: { $in: prodIdStrings } }
                          ]
                      })
                      .sort({ createdAt: -1 })
                      .toArray()
                : Promise.resolve([])
        ]);

        const productMap = new Map(fetchedProducts.map((p) => [p._id.toString(), p]));
        const purchasesByProd = new Map();
        for (const pur of fetchedPurchases) {
            const key = pur.productId ? String(pur.productId) : '';
            if (!key) continue;
            if (!purchasesByProd.has(key)) purchasesByProd.set(key, []);
            purchasesByProd.get(key).push(pur);
        }

        // Validate each requested return line item
        const seenIndices = new Set();
        const validatedEntries = [];

        for (const reqItem of reqItems) {
            const itemIndex = Number(reqItem?.itemIndex);
            if (!Number.isInteger(itemIndex) || itemIndex < 0 || itemIndex >= saleItems.length) {
                return res.status(400).send({
                    success: false,
                    message: 'Invalid item index in return request'
                });
            }
            if (seenIndices.has(itemIndex)) {
                return res.status(400).send({
                    success: false,
                    message: 'Duplicate item index in return request'
                });
            }
            seenIndices.add(itemIndex);

            const saleItem = saleItems[itemIndex];
            const itemSummary = itemSummaries[itemIndex];
            const origQty = itemSummary.origQty;
            const remainingQty = itemSummary.activeHeldQty;

            const reqQty = Number(reqItem?.quantity);
            if (!Number.isInteger(reqQty) || reqQty < 1 || reqQty > remainingQty) {
                return res.status(400).send({
                    success: false,
                    message: `Invalid return quantity for ${saleItem.name || 'item'} (max ${remainingQty})`
                });
            }

            const isImeiTrackedItem = itemSummary.issuedImeisWithStatus.length > 0;
            let matchedImeis = [];
            const pickedKeys = new Set();
            if (isImeiTrackedItem) {
                const reqImeis = Array.isArray(reqItem?.imeis) ? reqItem.imeis : [];
                if (reqImeis.length !== reqQty) {
                    return res.status(400).send({
                        success: false,
                        message: `Please select ${reqQty} IMEI(s) to return for ${saleItem.name || 'item'}`
                    });
                }

                const activeHeldImeiMap = new Map(
                    itemSummary.activeHeldImeis.map((im) => [im.imei1.toLowerCase(), im])
                );
                const returnedKeySet = new Set(
                    itemSummary.issuedImeisWithStatus
                        .filter((x) => x.isAlreadyReturned)
                        .map((x) => x.imei1.toLowerCase())
                );

                for (const rawIm of reqImeis) {
                    const key = getImeiLowerKey(rawIm);
                    if (!key || !activeHeldImeiMap.has(key)) {
                        if (key && returnedKeySet.has(key)) {
                            return res.status(400).send({
                                success: false,
                                message: `IMEI "${rawIm?.imei1 || rawIm}" has already been returned earlier`
                            });
                        }
                        return res.status(400).send({
                            success: false,
                            message: `IMEI "${rawIm?.imei1 || rawIm}" is not currently held on this invoice for ${saleItem.name || 'item'}`
                        });
                    }
                    if (pickedKeys.has(key)) {
                        return res.status(400).send({
                            success: false,
                            message: `Duplicate IMEI "${activeHeldImeiMap.get(key).imei1}" selected`
                        });
                    }
                    pickedKeys.add(key);
                    matchedImeis.push(activeHeldImeiMap.get(key));
                }
            }

            // Validate replacement stock & replacement IMEIs if customerAction === 'replace'
            const pidStr = saleItem?.productId ? String(saleItem.productId) : '';
            const prod = pidStr ? productMap.get(pidStr) : null;
            const vIdx = prod && Array.isArray(prod.variants) ? findMatchingVariantIndex(prod.variants, saleItem) : -1;
            const variant = vIdx !== -1 ? prod.variants[vIdx] : null;

            let matchedReplacementImeis = [];
            if (customerAction === 'replace') {
                if (!prod || !variant) {
                    return res.status(400).send({
                        success: false,
                        message: `Catalog product "${saleItem.name || 'Item'}" not found for replacement`
                    });
                }
                const liveStock = Math.max(0, Number(variant.quantity) || 0);
                if (liveStock < reqQty) {
                    return res.status(400).send({
                        success: false,
                        message: `Not enough healthy stock to replace "${saleItem.name || 'Item'}" (Available: ${liveStock}, Needed: ${reqQty})`
                    });
                }

                const variantNeedsImei = Boolean(prod.hasImei || isImeiTrackedItem);
                if (variantNeedsImei) {
                    const liveImeis = (Array.isArray(variant.imeis) ? variant.imeis : [])
                        .map(normalizeImeiObj)
                        .filter(Boolean);
                    const liveImeiMap = new Map(liveImeis.map((im) => [im.imei1.toLowerCase(), im]));
                    const reqRepImeis = Array.isArray(reqItem?.replacementImeis) ? reqItem.replacementImeis : [];

                    if (reqRepImeis.length !== reqQty) {
                        return res.status(400).send({
                            success: false,
                            message: `Select ${reqQty} replacement IMEI(s) from healthy stock for "${saleItem.name || 'Item'}"`
                        });
                    }

                    const usedRepKeys = new Set();
                    for (const rawRep of reqRepImeis) {
                        const rKey = getImeiLowerKey(rawRep);
                        if (!rKey || !liveImeiMap.has(rKey)) {
                            return res.status(400).send({
                                success: false,
                                message: `Replacement IMEI "${rawRep?.imei1 || rawRep}" is not available in healthy stock`
                            });
                        }
                        if (pickedKeys.has(rKey)) {
                            return res.status(400).send({
                                success: false,
                                message: `Replacement IMEI "${liveImeiMap.get(rKey).imei1}" cannot be the same as the returned IMEI`
                            });
                        }
                        if (usedRepKeys.has(rKey)) {
                            return res.status(400).send({
                                success: false,
                                message: `Duplicate replacement IMEI "${liveImeiMap.get(rKey).imei1}" selected`
                            });
                        }
                        usedRepKeys.add(rKey);
                        matchedReplacementImeis.push(liveImeiMap.get(rKey));
                    }
                }
            }

            const unitSoldPrice = Number(saleItem.unitPrice) || round2((Number(saleItem.total) || 0) / origQty);
            const lineGrossSold = round2(unitSoldPrice * reqQty);

            validatedEntries.push({
                itemIndex,
                saleItem,
                itemSummary,
                prod,
                vIdx,
                reqQty,
                origQty,
                matchedImeis,
                matchedReplacementImeis,
                unitSoldPrice,
                lineGrossSold
            });
        }

        // Compute maximum allowed refund for the selected items (prorated against invoice discounts, excluding delivery fee)
        const totalPayable = round2(Math.max(0, Number(sale.totalPayable) || 0));
        const deliveryFee = round2(Math.max(0, Number(sale.deliveryFee) || 0));
        const existingRefundAmount = round2(Math.max(0, Number(sale.refundAmount) || 0));
        const netMerchPayable = round2(Math.max(0, totalPayable - deliveryFee));
        const remainingInvoiceCredit = round2(Math.max(0, netMerchPayable - existingRefundAmount));

        const calcInvoiceGross = saleItems.reduce((sum, it) => {
            const q = Math.max(1, Number(it?.quantity) || 1);
            const up = Number(it?.unitPrice) || round2((Number(it?.total) || 0) / q);
            return sum + up * q;
        }, 0);
        const invoiceSubtotal = Number(sale.subtotal) > 0 ? Number(sale.subtotal) : calcInvoiceGross;
        const selectedGrossTotal = validatedEntries.reduce((sum, e) => sum + e.lineGrossSold, 0);

        const isReturningAllRemaining = customerAction === 'refund' && saleItems.every((it, idx) => {
            const s = itemSummaries[idx];
            const matchedEntry = validatedEntries.find((e) => e.itemIndex === idx);
            const addQ = matchedEntry ? matchedEntry.reqQty : 0;
            return s.netRefundedQty + addQ >= s.origQty;
        });

        const proratedMaxForSelection = isReturningAllRemaining
            ? remainingInvoiceCredit
            : invoiceSubtotal > 0
              ? round2(Math.min(remainingInvoiceCredit, (netMerchPayable * selectedGrossTotal) / invoiceSubtotal))
              : remainingInvoiceCredit;

        const maxAllowedRefund = round2(Math.max(0, Math.min(remainingInvoiceCredit, Math.max(proratedMaxForSelection, Math.min(remainingInvoiceCredit, selectedGrossTotal)))));

        let returnCreditAmount = 0;
        if (customerAction === 'refund') {
            const rawRefund = req.body?.refundAmount;
            const parsedRefund = Number(rawRefund);
            if (rawRefund === undefined || rawRefund === null || rawRefund === '' || !Number.isFinite(parsedRefund)) {
                return res.status(400).send({
                    success: false,
                    message: 'Enter a valid return amount'
                });
            }
            returnCreditAmount = round2(parsedRefund);
            if (returnCreditAmount < 0 || returnCreditAmount > maxAllowedRefund + 0.01) {
                return res.status(400).send({
                    success: false,
                    message: `Return amount cannot exceed sold price (${maxAllowedRefund})`
                });
            }
            returnCreditAmount = round2(Math.min(maxAllowedRefund, returnCreditAmount));
        }

        // Settlement breakdown: offset unpaid customer due first, then pay actual cash refund
        // IMPORTANT: Keep sale.paidAmount untouched so historical Collection stats never shrink!
        const currentDue = round2(Math.max(0, Number(sale.dueAmount) || 0));
        const currentPaid = round2(Math.max(0, Number(sale.paidAmount) || 0));
        const existingCashRefunded = round2(Math.max(0, Number(sale.cashRefunded) || 0));

        const dueAdjusted = customerAction === 'refund' ? round2(Math.min(currentDue, returnCreditAmount)) : 0;
        const maxPossibleCashBack = round2(Math.max(0, currentPaid - existingCashRefunded));
        const cashRefund = customerAction === 'refund'
            ? round2(Math.min(maxPossibleCashBack, Math.max(0, returnCreditAmount - dueAdjusted)))
            : 0;

        const newDueAmount = round2(Math.max(0, currentDue - dueAdjusted));
        const newRefundAmount = round2(existingRefundAmount + returnCreditAmount);
        const newCashRefunded = round2(existingCashRefunded + cashRefund);
        const newPaymentStatus = newDueAmount === 0 ? 'paid' : (currentPaid > 0 ? 'partial' : 'due');

        const requestedMethod = String(req.body?.refundMethod || 'Cash').trim();
        const matchedMethod = ALLOWED_REFUND_METHODS.find((m) => m.toLowerCase() === requestedMethod.toLowerCase());
        const resolvedRefundMethod = customerAction === 'replace'
            ? 'Product Replacement'
            : (cashRefund > 0 ? (matchedMethod || 'Cash') : (dueAdjusted > 0 ? 'Due Adjustment' : 'No Payout'));

        const cleanReason = String(req.body?.reason || '').trim() || (customerAction === 'replace' ? 'Product replacement' : 'Customer return');
        const now = new Date();
        const returnDateStr = formatDhakaDateStr(now);
        const localReturnNos = new Set();
        const groupReturnNo = await generateUniqueSaleReturnNo(returnCollection, localReturnNos);

        // Process inventory mutations per line item & prepare documents for `returns` collection
        const updatedSaleItems = saleItems.map((it) => ({ ...it }));
        const returnDocsToInsert = [];
        const touchedProductIds = new Set();

        // Allocate returnCreditAmount, cashRefund, and dueAdjusted proportionally across selected lines
        let remCredit = returnCreditAmount;
        let remCash = cashRefund;
        let remDueAdj = dueAdjusted;

        for (let i = 0; i < validatedEntries.length; i++) {
            const entry = validatedEntries[i];
            const isLast = i === validatedEntries.length - 1;
            const shareRatio = selectedGrossTotal > 0 ? entry.lineGrossSold / selectedGrossTotal : 1 / validatedEntries.length;

            const lineCredit = isLast ? remCredit : round2(returnCreditAmount * shareRatio);
            const lineCash = isLast ? remCash : round2(cashRefund * shareRatio);
            const lineDueAdj = isLast ? remDueAdj : round2(dueAdjusted * shareRatio);
            remCredit = round2(Math.max(0, remCredit - lineCredit));
            remCash = round2(Math.max(0, remCash - lineCash));
            remDueAdj = round2(Math.max(0, remDueAdj - lineDueAdj));

            const returnNo = i === 0
                ? groupReturnNo
                : await generateUniqueSaleReturnNo(returnCollection, localReturnNos);

            const pidStr = entry.saleItem?.productId ? String(entry.saleItem.productId) : '';
            const purs = pidStr ? (purchasesByProd.get(pidStr) || []) : [];
            const origin = resolveOriginBatchAndCost(entry.saleItem, entry.prod, purs, entry.matchedImeis);

            const finalSupplierId = overrideSupplierDoc
                ? overrideSupplierDoc._id
                : origin.supplierId;
            const finalSupplierIdStr = finalSupplierId ? finalSupplierId.toString() : origin.supplierIdStr;
            const finalSupplierName = overrideSupplierDoc
                ? overrideSupplierDoc.name
                : (String(req.body?.supplierName || '').trim() || origin.supplierName || 'Default Supplier');

            const returnedItemCost = Math.round(origin.unitCostPrice * entry.reqQty);

            // Step A: If customerAction === 'replace', deduct replacement unit(s) from healthy stock FIRST
            let replacementCost = 0;
            let deductedUnitsMeta = [];
            if (customerAction === 'replace' && entry.prod && entry.vIdx !== -1) {
                const deductRes = deductReplacementFromVariant(
                    entry.prod.variants[entry.vIdx],
                    entry.reqQty,
                    entry.matchedReplacementImeis,
                    now
                );
                entry.prod.variants[entry.vIdx] = deductRes.updatedVariant;
                replacementCost = deductRes.totalCost;
                deductedUnitsMeta = Array.isArray(deductRes.deductedUnitsMeta) ? deductRes.deductedUnitsMeta : [];
                touchedProductIds.add(pidStr);
            }

            // Step B: If disposition === 'restocked' (neither damaged checkbox checked), restock returned unit(s) to healthy stock
            if (disposition === 'restocked' && entry.prod && entry.vIdx !== -1) {
                entry.prod.variants[entry.vIdx] = restockVariantInventory(
                    entry.prod.variants[entry.vIdx],
                    {
                        ...entry.saleItem,
                        baseCostPrice: origin.unitPurchasePrice,
                        unitCostPrice: origin.unitCostPrice,
                        supplierId: finalSupplierId,
                        supplierName: finalSupplierName
                    },
                    entry.reqQty,
                    entry.matchedImeis,
                    returnNo,
                    sale.invoiceNo,
                    now
                );
                touchedProductIds.add(pidStr);
            }

            // Step C: Calculate recovered asset cost & daily profit delta
            // - restocked: asset worth returnedItemCost is back in shop stock
            // - pending_supplier_return: asset worth returnedItemCost is expected back from supplier
            // - damaged_loss: 0 recovered!
            const recoveredAssetCost = disposition === 'damaged_loss' ? 0 : returnedItemCost;
            const returnProfitDelta = Math.round(-lineCredit - replacementCost + recoveredAssetCost);

            const prevRepUnitsMeta = Array.isArray(updatedSaleItems[entry.itemIndex].replacementUnitsMeta)
                ? updatedSaleItems[entry.itemIndex].replacementUnitsMeta
                : [];
            updatedSaleItems[entry.itemIndex] = {
                ...updatedSaleItems[entry.itemIndex],
                ...(deductedUnitsMeta.length > 0
                    ? {
                        replacementUnitsMeta: [
                            ...prevRepUnitsMeta,
                            ...deductedUnitsMeta.map((m) => ({ ...m, returnNo }))
                        ]
                    }
                    : {}),
                lastReturnDisposition: disposition,
                lastCustomerAction: customerAction
            };

            const variantBarcode =
                entry.prod && entry.vIdx !== -1
                    ? (entry.prod.variants[entry.vIdx]?.barcode || entry.saleItem.barcode || '')
                    : (entry.saleItem.barcode || '');
            const variantId =
                entry.prod && entry.vIdx !== -1
                    ? (entry.prod.variants[entry.vIdx]?.variantId || entry.saleItem.variantId || '')
                    : (entry.saleItem.variantId || '');
            const variantTitle =
                entry.prod && entry.vIdx !== -1
                    ? (entry.prod.variants[entry.vIdx]?.title || entry.saleItem.variantTitle || 'Standard')
                    : (entry.saleItem.variantTitle || 'Standard');

            returnDocsToInsert.push({
                returnNo,
                groupReturnNo,
                newReturnEngine: true,
                saleId: sale._id,
                saleIdStr: sale._id.toString(),
                invoiceNo: sale.invoiceNo || '',
                saleItemIndex: entry.itemIndex,
                isReplacementReReturn: entry.itemSummary.replacedQty > 0,
                replacementChainRound: customerAction === 'replace'
                    ? entry.itemSummary.replacedQty + 1
                    : entry.itemSummary.replacedQty,
                customer: {
                    name: sale.customer?.name || 'Walk-In Customer',
                    phone: sale.customer?.phone || '',
                    address: sale.customer?.address || ''
                },
                productId: pidStr && ObjectId.isValid(pidStr) ? new ObjectId(pidStr) : null,
                productIdStr: pidStr,
                productName: entry.saleItem.name || entry.prod?.name || 'Product',
                brand: entry.saleItem.brand || entry.prod?.brand || '',
                model: entry.saleItem.model || entry.prod?.model || '',
                image: resolveProductImage(entry.prod, entry.saleItem),
                variantId,
                variantTitle,
                barcode: variantBarcode,
                hasImei: Boolean(entry.prod?.hasImei || entry.matchedImeis.length > 0),
                quantity: entry.reqQty,
                imeis: entry.matchedImeis,

                customerAction,
                unitSoldPrice: entry.unitSoldPrice,
                soldSubtotal: entry.lineGrossSold,
                refundAmount: lineCredit,
                refundCreditAmount: lineCredit,
                cashRefunded: lineCash,
                dueAdjusted: lineDueAdj,
                refundMethod: resolvedRefundMethod,
                replacementImeis: entry.matchedReplacementImeis,
                replacementCost,

                unitPurchasePrice: origin.unitPurchasePrice,
                unitCostPrice: origin.unitCostPrice,
                returnedItemCost,
                initialRecoveredCost: recoveredAssetCost,
                recoveredAssetCost,
                returnProfitDelta,
                resolutionProfitDelta: 0,

                supplierId: finalSupplierId,
                supplierIdStr: finalSupplierIdStr,
                supplierName: finalSupplierName,
                purchaseId: origin.purchaseId,
                purchaseInvoiceNo: origin.purchaseInvoiceNo,

                isDamaged,
                willReturnToSupplier,
                disposition,
                status: disposition, // 'restocked' | 'pending_supplier_return' | 'damaged_loss'
                pendingQuantity: willReturnToSupplier ? entry.reqQty : 0,
                pendingImeis: willReturnToSupplier ? entry.matchedImeis : [],
                supplierResolution: null,

                reason: cleanReason,
                returnDate: now,
                returnDateStr,
                createdAt: now,
                updatedAt: now
            });
        }

        // Build compact snapshots pushed onto sale.returns array for invoice details view
        const existingSaleReturns = Array.isArray(sale.returns) ? sale.returns : [];
        const newSaleReturnEntries = returnDocsToInsert.map((doc) => ({
            returnNo: doc.returnNo,
            returnId: doc.returnNo,
            newReturnEngine: true,
            returnDate: now,
            date: now,
            reason: doc.reason,
            customerAction: doc.customerAction,
            disposition: doc.disposition,
            status: doc.status,
            isDamaged: doc.isDamaged,
            willReturnToSupplier: doc.willReturnToSupplier,
            restock: doc.status === 'restocked',
            refundAmount: doc.refundCreditAmount,
            refundCreditAmount: doc.refundCreditAmount,
            dueAdjusted: doc.dueAdjusted,
            cashRefunded: doc.cashRefunded,
            refundMethod: doc.refundMethod,
            returnedItemCost: doc.returnedItemCost,
            replacementCost: doc.replacementCost,
            recoveredAssetCost: doc.recoveredAssetCost,
            supplierId: doc.supplierIdStr,
            supplierName: doc.supplierName,
            items: [
                {
                    itemIndex: doc.saleItemIndex,
                    productId: doc.productIdStr,
                    variantId: doc.variantId,
                    name: doc.productName,
                    variantTitle: doc.variantTitle,
                    barcode: doc.barcode,
                    quantity: doc.quantity,
                    unitPrice: doc.unitSoldPrice,
                    imeis: doc.imeis,
                    replacementImeis: doc.replacementImeis
                }
            ]
        }));

        const allSaleReturnsAfter = [...existingSaleReturns, ...newSaleReturnEntries];

        // Deterministically sync every saleItem's net refunded qty, replaced qty, IMEIs, and status
        for (let idx = 0; idx < updatedSaleItems.length; idx++) {
            const summary = deriveSaleItemReturnSummary(updatedSaleItems[idx], idx, allSaleReturnsAfter);
            updatedSaleItems[idx] = {
                ...updatedSaleItems[idx],
                returnedQuantity: summary.netRefundedQty,
                replacedQuantity: summary.replacedQty,
                returnedImeis: summary.allReturnedImeis,
                replacementImeis: summary.allReplacementImeis,
                returnStatus: summary.itemReturnStatus
            };
        }
        const newReturnStatus = deriveSaleOverallReturnStatus(updatedSaleItems, allSaleReturnsAfter);

        const draftSale = {
            ...sale,
            items: updatedSaleItems,
            refundAmount: newRefundAmount,
            cashRefunded: newCashRefunded
        };
        const financials = computeSaleFinancialsAfterReturns(
            draftSale,
            allSaleReturnsAfter,
            productMap,
            purchasesByProd
        );

        const atomicFilter = {
            _id: sale._id,
            $or: [
                { refundAmount: existingRefundAmount },
                ...(existingRefundAmount === 0 ? [{ refundAmount: { $exists: false } }] : [])
            ],
            ...(Array.isArray(sale.returns) ? { returns: { $size: existingSaleReturns.length } } : {})
        };

        const updatedResult = await salesCollection.findOneAndUpdate(
            atomicFilter,
            {
                $set: {
                    items: updatedSaleItems,
                    returnStatus: newReturnStatus,
                    refundAmount: newRefundAmount,
                    cashRefunded: newCashRefunded,
                    dueAmount: newDueAmount,
                    paymentStatus: newPaymentStatus,
                    totalCost: financials.effectiveTotalCost,
                    grossProfit: financials.grossProfit,
                    returns: allSaleReturnsAfter,
                    updatedAt: now
                }
            },
            { returnDocument: 'after' }
        );

        const updatedSale = updatedResult && (updatedResult._id ? updatedResult : updatedResult.value);
        if (!updatedSale) {
            return res.status(409).send({
                success: false,
                message: 'Sale record changed concurrently. Please refresh and try again.'
            });
        }

        // Insert into `returns` collection
        if (returnDocsToInsert.length > 0) {
            await returnCollection.insertMany(returnDocsToInsert);
        }

        // Persist product stock / IMEI mutations (for replacements & direct restocks)
        if (touchedProductIds.size > 0) {
            const bulkOps = [];
            for (const pidStr of touchedProductIds) {
                const prod = productMap.get(pidStr);
                if (!prod) continue;
                const totalStock = (prod.variants || []).reduce(
                    (sum, v) => sum + (Number(v.quantity) || 0),
                    0
                );
                bulkOps.push({
                    updateOne: {
                        filter: { _id: prod._id },
                        update: {
                            $set: {
                                variants: prod.variants,
                                quantity: totalStock,
                                updatedAt: now
                            }
                        }
                    }
                });
            }
            if (bulkOps.length > 0) {
                await productCollection.bulkWrite(bulkOps, { ordered: false });
            }
        }

        res.send({
            success: true,
            message:
                customerAction === 'replace'
                    ? `Replacement processed (${groupReturnNo})`
                    : `Return processed (${groupReturnNo})`,
            returnRecords: returnDocsToInsert,
            sale: updatedSale
        });
    } catch (err) {
        console.error('Error processing sale return:', err);
        res.status(500).send({
            success: false,
            message: err.message || 'Failed to process sale return'
        });
    }
};

function generateDispatchNo() {
    const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    let code = '';
    for (let i = 0; i < 5; i++) {
        code += chars[crypto.randomInt(0, chars.length)];
    }
    return `SDISP-${code}`;
}

/**
 * GET /returns
 * Lists return records from `returns` collection with filtering, pagination, and KPI stats.
 */
const getReturns = async (req, res) => {
    const { returnCollection, supplierCollection } = getCollections();

    try {
        const {
            search,
            status,
            customerAction,
            supplierId,
            includeUnassigned,
            productId,
            startDate,
            endDate,
            page,
            limit,
            sortBy = 'createdAt',
            sortOrder = 'desc'
        } = req.query;

        const andConditions = [];

        if (status && status !== 'all') {
            if (status === 'damaged') {
                andConditions.push({ isDamaged: true });
            } else if (status === 'active_supplier_claim') {
                andConditions.push({ status: { $in: ['pending_supplier_return', 'sent_to_supplier'] } });
            } else {
                andConditions.push({ status: String(status).trim() });
            }
        }

        if (customerAction && customerAction !== 'all') {
            andConditions.push({ customerAction: String(customerAction).trim().toLowerCase() });
        }

        if (supplierId && supplierId !== 'all') {
            const supStr = String(supplierId).trim();
            const supOr = [{ supplierIdStr: supStr }];
            if (ObjectId.isValid(supStr)) {
                const supObjId = new ObjectId(supStr);
                supOr.push({ supplierId: supObjId });
                const supDoc = await supplierCollection.findOne({ _id: supObjId }, { projection: { name: 1 } });
                if (supDoc?.name && String(supDoc.name).trim()) {
                    const escaped = String(supDoc.name).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                    supOr.push({ supplierName: new RegExp(`^${escaped}$`, 'i') });
                }
            }
            if (includeUnassigned === 'true') {
                supOr.push(
                    { supplierId: null },
                    { supplierId: { $exists: false } },
                    { supplierIdStr: '' },
                    { supplierIdStr: { $exists: false } }
                );
            }
            andConditions.push({ $or: supOr });
        }

        if (productId && productId !== 'all') {
            const prodStr = String(productId).trim();
            const prodOr = [{ productIdStr: prodStr }];
            if (ObjectId.isValid(prodStr)) {
                prodOr.push({ productId: new ObjectId(prodStr) });
            }
            andConditions.push({ $or: prodOr });
        }

        if (startDate || endDate) {
            const dateRange = buildDhakaDateRange(startDate, endDate);
            if (dateRange) {
                andConditions.push({ returnDate: dateRange });
            }
        }

        if (search && String(search).trim()) {
            const clean = String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const regex = new RegExp(clean, 'i');
            andConditions.push({
                $or: [
                    { returnNo: regex },
                    { invoiceNo: regex },
                    { purchaseInvoiceNo: regex },
                    { productName: regex },
                    { variantTitle: regex },
                    { barcode: regex },
                    { supplierName: regex },
                    { 'customer.name': regex },
                    { 'customer.phone': regex },
                    { 'imeis.imei1': regex },
                    { 'imeis.imei2': regex },
                    { 'replacementImeis.imei1': regex },
                    { 'supplierDispatch.dispatchNo': regex },
                    { 'supplierDispatch.note': regex },
                    { reason: regex }
                ]
            });
        }

        const matchStage = andConditions.length > 0 ? { $and: andConditions } : {};
        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.max(1, Math.min(200, parseInt(limit, 10) || 15));
        const skipNum = (pageNum - 1) * limitNum;
        const allowedSorts = ['createdAt', 'returnDate', 'refundCreditAmount', 'cashRefunded', 'quantity'];
        const sortField = allowedSorts.includes(sortBy) ? sortBy : 'createdAt';
        const sortDir = sortOrder === 'asc' ? 1 : -1;

        const statsGroup = {
            $group: {
                _id: null,
                totalRecords: { $sum: 1 },
                totalUnits: { $sum: { $ifNull: ['$quantity', 0] } },
                totalCashRefunded: { $sum: { $ifNull: ['$cashRefunded', 0] } },
                totalReturnCredit: { $sum: { $ifNull: ['$refundCreditAmount', 0] } },
                totalDueAdjusted: { $sum: { $ifNull: ['$dueAdjusted', 0] } },
                pendingSupplierRecords: {
                    $sum: { $cond: [{ $eq: ['$status', 'pending_supplier_return'] }, 1, 0] }
                },
                pendingSupplierUnits: {
                    $sum: {
                        $cond: [
                            { $eq: ['$status', 'pending_supplier_return'] },
                            { $ifNull: ['$pendingQuantity', '$quantity'] },
                            0
                        ]
                    }
                },
                pendingSupplierCostValue: {
                    $sum: {
                        $cond: [
                            { $eq: ['$status', 'pending_supplier_return'] },
                            {
                                $multiply: [
                                    { $ifNull: ['$unitPurchasePrice', '$unitCostPrice', 0] },
                                    { $ifNull: ['$pendingQuantity', '$quantity'] }
                                ]
                            },
                            0
                        ]
                    }
                },
                sentToSupplierRecords: {
                    $sum: { $cond: [{ $eq: ['$status', 'sent_to_supplier'] }, 1, 0] }
                },
                sentToSupplierUnits: {
                    $sum: {
                        $cond: [
                            { $eq: ['$status', 'sent_to_supplier'] },
                            { $ifNull: ['$pendingQuantity', '$quantity'] },
                            0
                        ]
                    }
                },
                sentToSupplierCostValue: {
                    $sum: {
                        $cond: [
                            { $eq: ['$status', 'sent_to_supplier'] },
                            {
                                $multiply: [
                                    { $ifNull: ['$unitPurchasePrice', '$unitCostPrice', 0] },
                                    { $ifNull: ['$pendingQuantity', '$quantity'] }
                                ]
                            },
                            0
                        ]
                    }
                },
                totalSendingCost: { $sum: { $ifNull: ['$sendingCost', 0] } },
                damagedLossUnits: {
                    $sum: { $cond: [{ $eq: ['$status', 'damaged_loss'] }, { $ifNull: ['$quantity', 0] }, 0] }
                },
                damagedLossCostValue: {
                    $sum: { $cond: [{ $eq: ['$status', 'damaged_loss'] }, { $ifNull: ['$returnedItemCost', 0] }, 0] }
                },
                restockedUnits: {
                    $sum: { $cond: [{ $eq: ['$status', 'restocked'] }, { $ifNull: ['$quantity', 0] }, 0] }
                },
                settledSupplierUnits: {
                    $sum: { $cond: [{ $eq: ['$status', 'settled_with_supplier'] }, { $ifNull: ['$quantity', 0] }, 0] }
                },
                replacedToCustomerUnits: {
                    $sum: { $cond: [{ $eq: ['$customerAction', 'replace'] }, { $ifNull: ['$quantity', 0] }, 0] }
                }
            }
        };

        const [facetRes, overallRes] = await Promise.all([
            returnCollection
                .aggregate([
                    { $match: matchStage },
                    {
                        $facet: {
                            summary: [statsGroup],
                            items: [
                                { $sort: { [sortField]: sortDir, _id: -1 } },
                                { $skip: skipNum },
                                { $limit: limitNum }
                            ]
                        }
                    }
                ])
                .toArray(),
            returnCollection.aggregate([statsGroup]).toArray()
        ]);

        const emptySummary = {
            totalRecords: 0,
            totalUnits: 0,
            totalCashRefunded: 0,
            totalReturnCredit: 0,
            totalDueAdjusted: 0,
            pendingSupplierRecords: 0,
            pendingSupplierUnits: 0,
            pendingSupplierCostValue: 0,
            sentToSupplierRecords: 0,
            sentToSupplierUnits: 0,
            sentToSupplierCostValue: 0,
            totalSendingCost: 0,
            damagedLossUnits: 0,
            damagedLossCostValue: 0,
            restockedUnits: 0,
            settledSupplierUnits: 0,
            replacedToCustomerUnits: 0
        };

        const filteredStats = facetRes?.[0]?.summary?.[0] || emptySummary;
        const overallStats = overallRes?.[0] || emptySummary;
        const returns = facetRes?.[0]?.items || [];
        const totalCount = filteredStats.totalRecords;
        const totalPages = Math.ceil(totalCount / limitNum) || 1;

        res.send({
            success: true,
            returns,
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
        console.error('Error fetching returns:', err);
        res.status(500).send({ success: false, message: 'Failed to fetch return records' });
    }
};

/**
 * POST /returns/supplier-send
 * Step 2: Dispatches one or multiple `pending_supplier_return` items to a supplier (`sent_to_supplier`),
 * recording per-item sending/courier cost attached only to each particular product return.
 */
const sendToSupplier = async (req, res) => {
    const { returnCollection, supplierCollection, salesCollection } = getCollections();

    try {
        const body = req.body || {};
        const rawItems = Array.isArray(body.items) ? body.items : [];
        if (rawItems.length === 0) {
            return res.status(400).send({
                success: false,
                message: 'Please select at least one pending return item to send to the supplier'
            });
        }

        // Load all requested return records
        const seenIds = new Set();
        const itemEntries = [];
        for (const it of rawItems) {
            const rawId = String(it?.returnId || it?._id || it?.returnNo || '').trim();
            if (!rawId || seenIds.has(rawId)) continue;
            seenIds.add(rawId);

            const q = ObjectId.isValid(rawId)
                ? { $or: [{ _id: new ObjectId(rawId) }, { returnNo: rawId }] }
                : { returnNo: rawId };
            const doc = await returnCollection.findOne(q);
            if (!doc) {
                return res.status(404).send({
                    success: false,
                    message: `Return record "${rawId}" not found`
                });
            }
            if (doc.status !== 'pending_supplier_return') {
                return res.status(400).send({
                    success: false,
                    message: `Return ${doc.returnNo} is currently "${doc.status}" and cannot be dispatched again`
                });
            }

            const hasExplicitCost =
                it?.sendingCost !== undefined &&
                it?.sendingCost !== null &&
                String(it.sendingCost).trim() !== '';
            const explicitCost = hasExplicitCost ? Number(it.sendingCost) : null;
            if (hasExplicitCost && (!Number.isFinite(explicitCost) || explicitCost < 0)) {
                return res.status(400).send({
                    success: false,
                    message: `Invalid sending cost for return ${doc.returnNo}`
                });
            }

            itemEntries.push({
                doc,
                qty: Math.max(1, Number(doc.pendingQuantity ?? doc.quantity) || 1),
                hasExplicitCost,
                explicitCost: hasExplicitCost ? Math.round(explicitCost) : 0
            });
        }

        if (itemEntries.length === 0) {
            return res.status(400).send({
                success: false,
                message: 'No valid return items provided'
            });
        }

        // Resolve target supplier
        const reqSupplierId = String(body.supplierId || '').trim();
        let resolvedSupplierDoc = null;
        if (reqSupplierId && ObjectId.isValid(reqSupplierId)) {
            resolvedSupplierDoc = await supplierCollection.findOne({ _id: new ObjectId(reqSupplierId) });
        }

        const fallbackDoc = itemEntries[0].doc;
        const finalSupplierId = resolvedSupplierDoc
            ? resolvedSupplierDoc._id
            : (fallbackDoc.supplierId && ObjectId.isValid(fallbackDoc.supplierId)
                ? new ObjectId(fallbackDoc.supplierId)
                : null);
        const finalSupplierIdStr = finalSupplierId
            ? finalSupplierId.toString()
            : (reqSupplierId || fallbackDoc.supplierIdStr || '');
        const finalSupplierName = (
            resolvedSupplierDoc?.name ||
            String(body.supplierName || '').trim() ||
            fallbackDoc.supplierName ||
            'Default Supplier'
        ).trim();

        // Compute per-item sending cost
        const anyExplicit = itemEntries.some((e) => e.hasExplicitCost);
        const rawTotalCost = Number(body.totalSendingCost);
        const parsedTotalCost = Number.isFinite(rawTotalCost) && rawTotalCost > 0
            ? Math.round(rawTotalCost)
            : 0;

        let perItemCosts = [];
        if (anyExplicit) {
            perItemCosts = itemEntries.map((e) => Math.max(0, Math.round(e.explicitCost || 0)));
        } else if (parsedTotalCost > 0) {
            let remPool = parsedTotalCost;
            let remUnits = itemEntries.reduce((s, e) => s + e.qty, 0);
            perItemCosts = itemEntries.map((e) => {
                if (remPool <= 0 || remUnits <= 0) return 0;
                const share = e.qty >= remUnits
                    ? remPool
                    : Math.round((remPool * e.qty) / remUnits);
                remPool = Math.max(0, remPool - share);
                remUnits = Math.max(0, remUnits - e.qty);
                return share;
            });
        } else {
            perItemCosts = itemEntries.map(() => 0);
        }

        const totalAllocatedSendingCost = perItemCosts.reduce((s, c) => s + c, 0);
        const now = new Date();
        const sentAt = resolveDhakaBusinessDate(body.sentDate, now);
        const sentDateStr = formatDhakaDateStr(sentAt);
        const cleanNote = String(body.note || '').trim().slice(0, 500);
        const dispatchNo = generateDispatchNo();

        const updatedReturns = [];
        const saleUpdatesBySaleId = new Map();

        for (let i = 0; i < itemEntries.length; i++) {
            const { doc } = itemEntries[i];
            const itemSendingCost = perItemCosts[i] || 0;
            const supplierDispatch = {
                dispatchNo,
                sentAt,
                sentDateStr,
                sendingCost: itemSendingCost,
                batchTotalSendingCost: totalAllocatedSendingCost,
                batchItemsCount: itemEntries.length,
                note: cleanNote,
                supplierId: finalSupplierIdStr,
                supplierName: finalSupplierName
            };

            const updRes = await returnCollection.findOneAndUpdate(
                { _id: doc._id, status: 'pending_supplier_return' },
                {
                    $set: {
                        status: 'sent_to_supplier',
                        supplierId: finalSupplierId,
                        supplierIdStr: finalSupplierIdStr,
                        supplierName: finalSupplierName,
                        sendingCost: itemSendingCost,
                        remainingSendingCost: itemSendingCost,
                        supplierDispatch,
                        updatedAt: now
                    }
                },
                { returnDocument: 'after' }
            );

            const updatedDoc = updRes && (updRes._id ? updRes : updRes.value);
            if (!updatedDoc) {
                return res.status(409).send({
                    success: false,
                    message: `Return ${doc.returnNo} changed concurrently. Please refresh and try again.`
                });
            }
            updatedReturns.push(updatedDoc);

            if (doc.saleId && ObjectId.isValid(doc.saleId)) {
                const sKey = doc.saleId.toString();
                if (!saleUpdatesBySaleId.has(sKey)) saleUpdatesBySaleId.set(sKey, []);
                saleUpdatesBySaleId.get(sKey).push({
                    returnNo: doc.returnNo,
                    sendingCost: itemSendingCost,
                    supplierDispatch
                });
            }
        }

        // Sync linked sales' return entries
        for (const [sKey, updates] of saleUpdatesBySaleId.entries()) {
            const sale = await salesCollection.findOne({ _id: new ObjectId(sKey) });
            if (!sale) continue;
            const updateMap = new Map(updates.map((u) => [u.returnNo, u]));
            const nextSaleReturns = (Array.isArray(sale.returns) ? sale.returns : []).map((sr) => {
                const hit = updateMap.get(sr.returnNo || sr.returnId);
                if (!hit) return sr;
                return {
                    ...sr,
                    status: 'sent_to_supplier',
                    supplierId: finalSupplierIdStr,
                    supplierName: finalSupplierName,
                    sendingCost: hit.sendingCost,
                    supplierDispatch: hit.supplierDispatch
                };
            });
            await salesCollection.updateOne(
                { _id: sale._id },
                { $set: { returns: nextSaleReturns, updatedAt: now } }
            );
        }

        res.send({
            success: true,
            message:
                updatedReturns.length === 1
                    ? `Sent ${updatedReturns[0].returnNo} to ${finalSupplierName} (${dispatchNo})`
                    : `Sent ${updatedReturns.length} items to ${finalSupplierName} (${dispatchNo})`,
            dispatchNo,
            totalSendingCost: totalAllocatedSendingCost,
            returnRecords: updatedReturns
        });
    } catch (err) {
        console.error('Error dispatching return(s) to supplier:', err);
        res.status(500).send({
            success: false,
            message: err.message || 'Failed to send item(s) to supplier'
        });
    }
};

/**
 * GET /returns/pending-by-product?productId=...&supplierId=...&status=sent_to_supplier
 * Used by New Purchase page (Step 3) to show strictly `sent_to_supplier` items ready to take back.
 */
const getPendingReturnsByProduct = async (req, res) => {
    const { returnCollection, productCollection, supplierCollection } = getCollections();

    try {
        const productId = String(req.query.productId || '').trim();
        const supplierId = String(req.query.supplierId || '').trim();
        const requestedStatus = String(req.query.status || 'sent_to_supplier').trim();

        if (!productId) {
            return res.status(400).send({ success: false, message: 'productId is required' });
        }

        const statusFilter = requestedStatus === 'all_active'
            ? { status: { $in: ['pending_supplier_return', 'sent_to_supplier'] } }
            : { status: requestedStatus };

        const andConds = [
            statusFilter,
            {
                $or: [
                    { productIdStr: productId },
                    ...(ObjectId.isValid(productId) ? [{ productId: new ObjectId(productId) }] : [])
                ]
            }
        ];

        if (supplierId && supplierId !== 'all') {
            const supOr = [{ supplierIdStr: supplierId }];
            if (ObjectId.isValid(supplierId)) {
                const supObjId = new ObjectId(supplierId);
                supOr.push({ supplierId: supObjId });
                const supDoc = await supplierCollection.findOne({ _id: supObjId }, { projection: { name: 1 } });
                if (supDoc?.name && String(supDoc.name).trim()) {
                    const escaped = String(supDoc.name).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                    supOr.push({ supplierName: new RegExp(`^${escaped}$`, 'i') });
                }
            }
            andConds.push({ $or: supOr });
        }

        const [records, product] = await Promise.all([
            returnCollection
                .find({ $and: andConds })
                .sort({ 'supplierDispatch.sentAt': 1, createdAt: 1 })
                .toArray(),
            ObjectId.isValid(productId)
                ? productCollection.findOne({ _id: new ObjectId(productId) }, { projection: { variants: 1, productType: 1 } })
                : Promise.resolve(null)
        ]);

        // Group by variant combination key / variantTitle / barcode
        const variantMap = new Map();
        const prodVariants = Array.isArray(product?.variants) ? product.variants : [];

        for (const rec of records) {
            const matchedVar = prodVariants.find((v) => {
                if (rec.variantId && v.variantId && String(rec.variantId) === String(v.variantId)) return true;
                if (rec.barcode && v.barcode && String(rec.barcode).toLowerCase() === String(v.barcode).toLowerCase()) return true;
                return String(rec.variantTitle || '').trim().toLowerCase() === String(v.title || '').trim().toLowerCase();
            });

            const comboKey = Array.isArray(matchedVar?.combination) && matchedVar.combination.length > 0
                ? matchedVar.combination.join(',')
                : (rec.variantTitle || 'Standard');

            const existing = variantMap.get(comboKey) || {
                comboKey,
                variantId: matchedVar?.variantId || rec.variantId || '',
                variantTitle: matchedVar?.title || rec.variantTitle || 'Standard',
                barcode: matchedVar?.barcode || rec.barcode || '',
                retailPrice: Number(matchedVar?.retailPrice) || 0,
                mrp: Number(matchedVar?.mrp) || 0,
                prevPurchasePrice: 0,
                totalPrevPaidCost: 0,
                totalSendingCost: 0,
                pendingQty: 0,
                pendingImeis: [],
                records: []
            };

            const pQty = Math.max(1, Number(rec.pendingQuantity ?? rec.quantity) || 1);
            const uPrice = Number(rec.unitPurchasePrice || rec.unitCostPrice) || 0;
            const remSend = Math.round(Math.max(0, Number(rec.remainingSendingCost ?? rec.sendingCost) || 0));

            existing.pendingQty += pQty;
            existing.totalPrevPaidCost = round2(existing.totalPrevPaidCost + uPrice * pQty);
            existing.prevPurchasePrice = existing.pendingQty > 0
                ? round2(existing.totalPrevPaidCost / existing.pendingQty)
                : uPrice;
            existing.totalSendingCost += remSend;

            if (Array.isArray(rec.pendingImeis) && rec.pendingImeis.length > 0) {
                existing.pendingImeis.push(...rec.pendingImeis);
            } else if (Array.isArray(rec.imeis) && rec.imeis.length > 0) {
                existing.pendingImeis.push(...rec.imeis);
            }
            existing.records.push(rec);
            variantMap.set(comboKey, existing);
        }

        const totalSendingCost = records.reduce(
            (s, r) => s + Math.round(Math.max(0, Number(r.remainingSendingCost ?? r.sendingCost) || 0)),
            0
        );

        res.send({
            success: true,
            status: requestedStatus,
            totalPendingUnits: records.reduce((s, r) => s + Math.max(1, Number(r.pendingQuantity ?? r.quantity) || 1), 0),
            totalSendingCost,
            variants: Array.from(variantMap.values()),
            records
        });
    } catch (err) {
        console.error('Error fetching pending supplier returns by product:', err);
        res.status(500).send({ success: false, message: 'Failed to load pending supplier returns' });
    }
};

/**
 * POST /returns/:id/supplier-settle
 * Settles a `sent_to_supplier` (or legacy `pending_supplier_return`) record with the supplier:
 * - resolutionType: 'replace' | 'refund' | 'refused'
 */
const settleSupplierReturn = async (req, res) => {
    const {
        returnCollection,
        productCollection,
        purchaseCollection,
        salesCollection
    } = getCollections();

    try {
        const id = String(req.params.id || '').trim();
        if (!id) {
            return res.status(400).send({ success: false, message: 'Return ID is required' });
        }

        const query = ObjectId.isValid(id)
            ? { $or: [{ _id: new ObjectId(id) }, { returnNo: id }] }
            : { returnNo: id };

        const returnDoc = await returnCollection.findOne(query);
        if (!returnDoc) {
            return res.status(404).send({ success: false, message: 'Return record not found' });
        }

        if (returnDoc.status !== 'sent_to_supplier' && returnDoc.status !== 'pending_supplier_return') {
            return res.status(400).send({
                success: false,
                message: `This return (${returnDoc.returnNo}) is already "${returnDoc.status}" and cannot be settled again`
            });
        }

        const resolutionType = String(req.body?.resolutionType || 'refund').trim().toLowerCase();
        if (!['replace', 'refund', 'refused'].includes(resolutionType)) {
            return res.status(400).send({
                success: false,
                message: 'Invalid resolutionType. Use "replace", "refund", or "refused".'
            });
        }

        const pendingQty = Math.max(1, Number(returnDoc.pendingQuantity ?? returnDoc.quantity) || 1);
        const remSendingCost = Math.round(
            Math.max(0, Number(returnDoc.remainingSendingCost ?? returnDoc.sendingCost) || 0)
        );
        const reason = String(req.body?.reason || '').trim() ||
            (resolutionType === 'replace'
                ? 'Replaced by supplier'
                : resolutionType === 'refund'
                  ? 'Refunded / credited by supplier'
                  : 'Warranty refused by supplier');

        const now = new Date();
        const resolvedDateStr = formatDhakaDateStr(now);
        const expectedCost = Math.round(Number(returnDoc.returnedItemCost) || (Number(returnDoc.unitCostPrice || returnDoc.unitPurchasePrice || 0) * pendingQty));

        let newStatus = 'settled_with_supplier';
        let newRecoveredAssetCost = expectedCost;
        let resolutionProfitDelta = 0;
        let normalizedNewImeis = [];
        let supplierRefundAmount = 0;
        let dueReduced = 0;
        let cashReceived = 0;
        let resolvedMethod = 'Replacement';

        // 1. Resolution: SUPPLIER REPLACED PRODUCT -> restock healthy unit(s) (with new IMEIs if IMEI-tracked)
        if (resolutionType === 'replace') {
            if (!returnDoc.productIdStr || !ObjectId.isValid(returnDoc.productIdStr)) {
                return res.status(400).send({
                    success: false,
                    message: 'Linked catalog product ID is invalid; cannot restock replacement'
                });
            }

            const product = await productCollection.findOne({ _id: new ObjectId(returnDoc.productIdStr) });
            if (!product || !Array.isArray(product.variants) || product.variants.length === 0) {
                return res.status(404).send({
                    success: false,
                    message: 'Catalog product not found to receive replacement stock'
                });
            }

            const vIdx = findMatchingVariantIndex(product.variants, returnDoc);
            if (vIdx === -1) {
                return res.status(400).send({
                    success: false,
                    message: `Matching variant "${returnDoc.variantTitle}" not found on product`
                });
            }

            const needsImei = Boolean(product.hasImei || returnDoc.hasImei);
            if (needsImei) {
                const rawImeis = Array.isArray(req.body?.replacementImeis) ? req.body.replacementImeis : [];
                normalizedNewImeis = rawImeis.map(normalizeImeiObj).filter(Boolean);

                if (normalizedNewImeis.length !== pendingQty) {
                    return res.status(400).send({
                        success: false,
                        message: `Please enter ${pendingQty} new replacement IMEI(s) received from supplier`
                    });
                }

                const localSeen = new Set();
                for (const im of normalizedNewImeis) {
                    const k1 = im.imei1.toLowerCase();
                    const k2 = im.imei2 ? im.imei2.toLowerCase() : '';
                    if (k2 && k1 === k2) {
                        return res.status(400).send({
                            success: false,
                            message: `IMEI 1 and IMEI 2 cannot be identical (${im.imei1})`
                        });
                    }
                    if (localSeen.has(k1) || (k2 && localSeen.has(k2))) {
                        return res.status(400).send({
                            success: false,
                            message: `Duplicate replacement IMEI entered (${im.imei1})`
                        });
                    }
                    localSeen.add(k1);
                    if (k2) localSeen.add(k2);

                    // Ensure replacement IMEI isn't already active in catalog
                    const activeConflict = await productCollection.findOne(
                        {
                            $or: [
                                { 'variants.imeis.imei1': new RegExp(`^${im.imei1.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
                                { 'variants.imeis.imei2': new RegExp(`^${im.imei1.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }
                            ]
                        },
                        { projection: { name: 1 } }
                    );
                    if (activeConflict) {
                        return res.status(400).send({
                            success: false,
                            message: `IMEI "${im.imei1}" is already in active stock under "${activeConflict.name}"`
                        });
                    }
                }
            }

            if (remSendingCost > 0) {
                // Create a dedicated replacement batch so remSendingCost attaches strictly to this product's replacement unit(s)
                const variant = product.variants[vIdx];
                const existingBatches = Array.isArray(variant.batches) ? [...variant.batches] : [];
                const unitBase = Math.round(
                    Math.max(0, Number(returnDoc.unitPurchasePrice || returnDoc.unitCostPrice) || 0)
                );
                existingBatches.push({
                    batchId: new ObjectId().toString(),
                    invoiceNo: `${returnDoc.returnNo} (${returnDoc.purchaseInvoiceNo || 'SUP-REPLACE'})`,
                    supplierId: returnDoc.supplierId || null,
                    supplierName: returnDoc.supplierName || 'Supplier Replacement',
                    supplierType: 'supplier_replacement',
                    purchasePrice: unitBase,
                    receivedQuantity: pendingQty,
                    remainingQuantity: pendingQty,
                    allocatedExtraCost: remSendingCost,
                    remainingExtraCost: remSendingCost,
                    imeis: normalizedNewImeis,
                    purchaseDate: now.toISOString(),
                    createdAt: now
                });

                const existingImeis = Array.isArray(variant.imeis) ? [...variant.imeis] : [];
                const seenSet = new Set(existingImeis.map(getImeiLowerKey).filter(Boolean));
                for (const im of normalizedNewImeis) {
                    const key = getImeiLowerKey(im);
                    if (key && !seenSet.has(key)) {
                        seenSet.add(key);
                        existingImeis.push(im);
                    }
                }

                product.variants[vIdx] = {
                    ...variant,
                    quantity: Math.max(0, (Number(variant.quantity) || 0) + pendingQty),
                    batches: existingBatches,
                    imeis: existingImeis,
                    updatedAt: now
                };
            } else {
                product.variants[vIdx] = restockVariantInventory(
                    product.variants[vIdx],
                    {
                        baseCostPrice: returnDoc.unitPurchasePrice || returnDoc.unitCostPrice,
                        unitCostPrice: returnDoc.unitCostPrice || returnDoc.unitPurchasePrice,
                        supplierId: returnDoc.supplierId,
                        supplierName: returnDoc.supplierName || 'Supplier Replacement'
                    },
                    pendingQty,
                    normalizedNewImeis,
                    returnDoc.returnNo,
                    returnDoc.purchaseInvoiceNo || 'SUP-REPLACE',
                    now
                );
            }

            const nextTotalStock = product.variants.reduce(
                (sum, v) => sum + (Number(v.quantity) || 0),
                0
            );

            await productCollection.updateOne(
                { _id: product._id },
                {
                    $set: {
                        variants: product.variants,
                        quantity: nextTotalStock,
                        updatedAt: now
                    }
                }
            );

            newRecoveredAssetCost = expectedCost;
            resolutionProfitDelta = 0;
        } else if (resolutionType === 'refund') {
            // 2. Resolution: SUPPLIER REFUNDED / CREDITED MONEY
            const rawAmt = req.body?.refundAmount;
            const parsedAmt = rawAmt === undefined || rawAmt === '' ? expectedCost : Number(rawAmt);
            if (!Number.isFinite(parsedAmt) || parsedAmt < 0) {
                return res.status(400).send({
                    success: false,
                    message: 'Enter a valid supplier refund/credit amount'
                });
            }
            supplierRefundAmount = round2(parsedAmt);
            const reqMethod = String(req.body?.settlementMethod || 'Cash').trim();
            resolvedMethod = ALLOWED_SUPPLIER_METHODS.find((m) => m.toLowerCase() === reqMethod.toLowerCase()) || 'Cash';

            if (resolvedMethod === 'Supplier Credit' && supplierRefundAmount > 0) {
                let remainingCredit = supplierRefundAmount;
                const touchedPurIds = new Set();

                // First try the original linked purchase
                if (returnDoc.purchaseId && ObjectId.isValid(returnDoc.purchaseId)) {
                    const purchase = await purchaseCollection.findOne({ _id: new ObjectId(returnDoc.purchaseId) });
                    if (purchase) {
                        const purDue = round2(Math.max(0, Number(purchase.dueAmount) || 0));
                        if (purDue > 0) {
                            const applyAmt = round2(Math.min(purDue, remainingCredit));
                            const nextPurDue = round2(Math.max(0, purDue - applyAmt));
                            const purPaid = round2(Math.max(0, Number(purchase.paidAmount) || 0));
                            const nextPurStatus = nextPurDue === 0 ? 'paid' : (purPaid > 0 ? 'partial' : 'due');
                            await purchaseCollection.updateOne(
                                { _id: purchase._id },
                                {
                                    $set: {
                                        dueAmount: nextPurDue,
                                        dueAdjusted: round2((Number(purchase.dueAdjusted) || 0) + applyAmt),
                                        refundAmount: round2((Number(purchase.refundAmount) || 0) + applyAmt),
                                        paymentStatus: nextPurStatus,
                                        updatedAt: now
                                    }
                                }
                            );
                            dueReduced = round2(dueReduced + applyAmt);
                            remainingCredit = round2(Math.max(0, remainingCredit - applyAmt));
                            touchedPurIds.add(purchase._id.toString());
                        }
                    }
                }

                // Allocate any remaining Supplier Credit FIFO across this supplier's other unpaid non-exchange purchases
                if (remainingCredit > 0 && (returnDoc.supplierId || returnDoc.supplierName)) {
                    const supOr = [];
                    if (returnDoc.supplierId && ObjectId.isValid(returnDoc.supplierId)) {
                        const sObj = new ObjectId(returnDoc.supplierId);
                        supOr.push(
                            { supplierId: sObj },
                            { supplierId: sObj.toString() },
                            { 'supplier.supplierId': sObj },
                            { 'supplier.supplierId': sObj.toString() }
                        );
                    }
                    if (returnDoc.supplierName && String(returnDoc.supplierName).trim()) {
                        const escaped = String(returnDoc.supplierName).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                        const rx = new RegExp(`^${escaped}$`, 'i');
                        supOr.push({ supplierName: rx }, { supplier: rx }, { 'supplier.name': rx });
                    }

                    if (supOr.length > 0) {
                        const unpaidPurchases = await purchaseCollection
                            .find({
                                $and: [
                                    { $or: supOr },
                                    { isExchange: { $ne: true } },
                                    { purchaseType: { $ne: 'exchange' } },
                                    { dueAmount: { $gt: 0 } }
                                ]
                            })
                            .sort({ purchaseDate: 1, createdAt: 1, _id: 1 })
                            .toArray();

                        for (const pur of unpaidPurchases) {
                            if (remainingCredit <= 0) break;
                            if (touchedPurIds.has(pur._id.toString())) continue;
                            const purDue = round2(Math.max(0, Number(pur.dueAmount) || 0));
                            if (purDue <= 0) continue;
                            const applyAmt = round2(Math.min(purDue, remainingCredit));
                            const nextPurDue = round2(Math.max(0, purDue - applyAmt));
                            const purPaid = round2(Math.max(0, Number(pur.paidAmount) || 0));
                            const nextPurStatus = nextPurDue === 0 ? 'paid' : (purPaid > 0 ? 'partial' : 'due');
                            await purchaseCollection.updateOne(
                                { _id: pur._id },
                                {
                                    $set: {
                                        dueAmount: nextPurDue,
                                        dueAdjusted: round2((Number(pur.dueAdjusted) || 0) + applyAmt),
                                        refundAmount: round2((Number(pur.refundAmount) || 0) + applyAmt),
                                        paymentStatus: nextPurStatus,
                                        updatedAt: now
                                    }
                                }
                            );
                            dueReduced = round2(dueReduced + applyAmt);
                            remainingCredit = round2(Math.max(0, remainingCredit - applyAmt));
                        }
                    }
                }
            }

            cashReceived = round2(Math.max(0, supplierRefundAmount - dueReduced));
            newRecoveredAssetCost = Math.round(supplierRefundAmount);
            resolutionProfitDelta = Math.round(supplierRefundAmount - expectedCost - remSendingCost);
        } else if (resolutionType === 'refused') {
            // 3. Resolution: SUPPLIER REFUSED WARRANTY -> Convert to Damaged Loss!
            newStatus = 'damaged_loss';
            resolvedMethod = 'Refused (Loss)';
            newRecoveredAssetCost = 0;
            resolutionProfitDelta = Math.round(-expectedCost - remSendingCost);
        }

        const supplierResolution = {
            resolutionType,
            resolvedAt: now,
            resolvedDateStr,
            reason,
            refundAmount: supplierRefundAmount,
            settlementMethod: resolvedMethod,
            dueReduced,
            cashReceived,
            sendingCost: remSendingCost,
            replacementImeis: normalizedNewImeis
        };

        const updatedReturnRes = await returnCollection.findOneAndUpdate(
            { _id: returnDoc._id, status: returnDoc.status },
            {
                $set: {
                    status: newStatus,
                    willReturnToSupplier: resolutionType !== 'refused',
                    pendingQuantity: 0,
                    pendingImeis: [],
                    remainingSendingCost: 0,
                    recoveredAssetCost: newRecoveredAssetCost,
                    resolutionProfitDelta,
                    supplierResolution,
                    updatedAt: now
                }
            },
            { returnDocument: 'after' }
        );

        const updatedReturnDoc = updatedReturnRes && (updatedReturnRes._id ? updatedReturnRes : updatedReturnRes.value);
        if (!updatedReturnDoc) {
            return res.status(409).send({
                success: false,
                message: 'Return status changed concurrently. Please refresh.'
            });
        }

        // Sync linked purchase financials when a pre-sale purchase_warranty claim is refunded via Cash/Bank/bKash
        if (
            returnDoc.sourceType === 'purchase_warranty' &&
            resolutionType === 'refund' &&
            cashReceived > 0 &&
            returnDoc.purchaseId &&
            ObjectId.isValid(returnDoc.purchaseId)
        ) {
            const linkedPur = await purchaseCollection.findOne({ _id: new ObjectId(returnDoc.purchaseId) });
            if (linkedPur) {
                const purPaid = round2(Math.max(0, Number(linkedPur.paidAmount) || 0));
                const purExistingCashRef = round2(Math.max(0, Number(linkedPur.cashRefunded) || 0));
                const syncCash = round2(Math.min(Math.max(0, purPaid - purExistingCashRef), cashReceived));
                if (syncCash > 0) {
                    await purchaseCollection.updateOne(
                        { _id: linkedPur._id },
                        {
                            $set: {
                                cashRefunded: round2(purExistingCashRef + syncCash),
                                refundAmount: round2((Number(linkedPur.refundAmount) || 0) + syncCash),
                                updatedAt: now
                            }
                        }
                    );
                }
            }
        }

        // Sync linked sale's returns entry & recalculate sale's lifetime grossProfit if cost recovery changed
        if (returnDoc.saleId && ObjectId.isValid(returnDoc.saleId)) {
            const sale = await salesCollection.findOne({ _id: new ObjectId(returnDoc.saleId) });
            if (sale) {
                const nextSaleReturns = (Array.isArray(sale.returns) ? sale.returns : []).map((sr) => {
                    if ((sr.returnNo || sr.returnId) === returnDoc.returnNo) {
                        return {
                            ...sr,
                            status: newStatus,
                            recoveredAssetCost: newRecoveredAssetCost,
                            supplierResolution
                        };
                    }
                    return sr;
                });

                const prodIdObjs = [
                    ...new Set(
                        (sale.items || [])
                            .map((it) => it?.productId)
                            .filter((pid) => pid && ObjectId.isValid(pid))
                            .map((pid) => String(pid))
                    )
                ].map((pid) => new ObjectId(pid));

                const prods = prodIdObjs.length > 0
                    ? await productCollection.find({ _id: { $in: prodIdObjs } }).toArray()
                    : [];
                const prodMap = new Map(prods.map((p) => [p._id.toString(), p]));

                const financials = computeSaleFinancialsAfterReturns(
                    sale,
                    nextSaleReturns,
                    prodMap,
                    new Map()
                );

                await salesCollection.updateOne(
                    { _id: sale._id },
                    {
                        $set: {
                            returns: nextSaleReturns,
                            totalCost: financials.effectiveTotalCost,
                            grossProfit: financials.grossProfit,
                            updatedAt: now
                        }
                    }
                );
            }
        }

        res.send({
            success: true,
            message:
                resolutionType === 'replace'
                    ? `Replacement received from supplier & added to stock (${returnDoc.returnNo})`
                    : resolutionType === 'refund'
                      ? `Supplier refund/credit settled (${returnDoc.returnNo})`
                      : `Marked as refused by supplier / damaged loss (${returnDoc.returnNo})`,
            returnRecord: updatedReturnDoc
        });
    } catch (err) {
        console.error('Error settling supplier return:', err);
        res.status(500).send({
            success: false,
            message: err.message || 'Failed to settle supplier return'
        });
    }
};

const deleteReturn = async (req, res) => {
    const {
        returnCollection,
        productCollection,
        purchaseCollection,
        salesCollection
    } = getCollections();

    try {
        const id = String(req.params.id || '').trim();
        if (!id) {
            return res.status(400).send({ success: false, message: 'Return ID is required' });
        }

        const query = ObjectId.isValid(id)
            ? { $or: [{ _id: new ObjectId(id) }, { returnNo: id }] }
            : { returnNo: id };

        const returnDoc = await returnCollection.findOne(query);
        if (!returnDoc) {
            return res.status(404).send({ success: false, message: 'Return record not found' });
        }

        if (returnDoc.status === 'settled_with_supplier' || (returnDoc.sourceType === 'purchase_warranty' && returnDoc.supplierResolution)) {
            return res.status(400).send({
                success: false,
                message: `Cannot delete return ${returnDoc.returnNo}: already settled with supplier.`
            });
        }

        // Block undo once some units were already taken back via New Purchase (partial supplier replacement);
        // reversing the full quantity would double-count stock and orphan the take-back purchase credit.
        const hasPartialTakeBack =
            (Array.isArray(returnDoc.partialResolutions) && returnDoc.partialResolutions.length > 0) ||
            (returnDoc.status === 'sent_to_supplier' &&
                returnDoc.pendingQuantity !== undefined &&
                returnDoc.pendingQuantity !== null &&
                Number(returnDoc.pendingQuantity) < Math.max(1, Number(returnDoc.quantity) || 1));
        if (hasPartialTakeBack) {
            return res.status(400).send({
                success: false,
                message: `Cannot delete return ${returnDoc.returnNo}: some unit(s) were already taken back from the supplier via a purchase. Settle the remaining unit(s) instead.`
            });
        }

        const wasRestocked = returnDoc.disposition === 'restocked' || returnDoc.status === 'restocked';
        const wasReplacement = returnDoc.customerAction === 'replace';
        const isPurchaseWarranty = returnDoc.sourceType === 'purchase_warranty';
        const qty = Math.max(1, Number(returnDoc.quantity) || 1);
        const now = new Date();

        // LIFO / Dependent-Return Guard for chained warranty replacements:
        // Prevent undoing an earlier replacement return while a newer return on the same item still exists.
        if (wasReplacement && returnDoc.saleId && ObjectId.isValid(returnDoc.saleId)) {
            const siblingReturns = await returnCollection
                .find({
                    saleId: new ObjectId(returnDoc.saleId),
                    _id: { $ne: returnDoc._id }
                })
                .sort({ createdAt: 1 })
                .toArray();

            const thisTime = new Date(returnDoc.createdAt || returnDoc.returnDate || 0).getTime();
            const repImeiKeys = new Set(
                (Array.isArray(returnDoc.replacementImeis) ? returnDoc.replacementImeis : [])
                    .map(getImeiLowerKey)
                    .filter(Boolean)
            );

            for (const sib of siblingReturns) {
                const sibTime = new Date(sib.createdAt || sib.returnDate || 0).getTime();
                if (sibTime < thisTime) continue;

                const sameItem =
                    (Number.isInteger(returnDoc.saleItemIndex) && Number.isInteger(sib.saleItemIndex)
                        ? sib.saleItemIndex === returnDoc.saleItemIndex
                        : (returnDoc.productIdStr && sib.productIdStr === returnDoc.productIdStr));
                if (!sameItem) continue;

                if (repImeiKeys.size > 0) {
                    const sibReturnedRepImei = (Array.isArray(sib.imeis) ? sib.imeis : []).some((im) =>
                        repImeiKeys.has(getImeiLowerKey(im))
                    );
                    if (sibReturnedRepImei) {
                        return res.status(400).send({
                            success: false,
                            message: `Cannot undo return ${returnDoc.returnNo}: its replacement unit was already returned in a newer return (${sib.returnNo}). Undo ${sib.returnNo} first.`
                        });
                    }
                } else {
                    return res.status(400).send({
                        success: false,
                        message: `Cannot undo return ${returnDoc.returnNo}: a newer return (${sib.returnNo}) was recorded after this replacement. Undo ${sib.returnNo} first.`
                    });
                }
            }
        }

        // Pre-load and validate product inventory before deleting the return doc
        let product = null;
        let vIdx = -1;
        if ((wasRestocked || wasReplacement || isPurchaseWarranty) && returnDoc.productIdStr && ObjectId.isValid(returnDoc.productIdStr)) {
            product = await productCollection.findOne({ _id: new ObjectId(returnDoc.productIdStr) });
            if (product && Array.isArray(product.variants)) {
                vIdx = findMatchingVariantIndex(product.variants, returnDoc);
            }
        }

        if (wasRestocked && product && vIdx !== -1) {
            const variant = product.variants[vIdx];
            const liveQty = Math.max(0, Number(variant.quantity) || 0);
            if (liveQty < qty) {
                return res.status(400).send({
                    success: false,
                    message: `Cannot undo return ${returnDoc.returnNo}: restocked unit(s) appear to have already been sold or removed from stock (Available: ${liveQty}, Needed: ${qty}).`
                });
            }

            const returnedImeis = Array.isArray(returnDoc.imeis) ? returnDoc.imeis : [];
            if (returnedImeis.length > 0) {
                const liveImeiKeys = new Set(
                    (Array.isArray(variant.imeis) ? variant.imeis : [])
                        .map(getImeiLowerKey)
                        .filter(Boolean)
                );
                for (const im of returnedImeis) {
                    const key = getImeiLowerKey(im);
                    if (key && !liveImeiKeys.has(key)) {
                        const label = typeof im === 'object' ? (im.imei1 || im.imei || key) : String(im);
                        return res.status(400).send({
                            success: false,
                            message: `Cannot undo return ${returnDoc.returnNo}: restocked IMEI "${label}" is no longer in stock (may have been resold).`
                        });
                    }
                }
            }
        }

        // Atomically claim/delete return record first to prevent concurrent double-reversal
        const deleteRes = await returnCollection.findOneAndDelete({
            _id: returnDoc._id,
            status: { $ne: 'settled_with_supplier' }
        });
        const deletedDoc = deleteRes && (deleteRes._id ? deleteRes : deleteRes.value);
        if (!deletedDoc) {
            return res.status(409).send({
                success: false,
                message: 'Return record already deleted or changed concurrently. Please refresh.'
            });
        }

        // Reverse product inventory mutations
        if ((wasRestocked || wasReplacement || isPurchaseWarranty) && product && vIdx !== -1) {
            let nextVariant = { ...product.variants[vIdx] };

            if (isPurchaseWarranty) {
                const restoreImeis = (Array.isArray(returnDoc.imeis) ? returnDoc.imeis : [])
                    .map(normalizeImeiObj)
                    .filter(Boolean);
                const batches = Array.isArray(nextVariant.batches) ? nextVariant.batches.map((b) => ({ ...b })) : [];
                let targetBatchIdx = -1;
                if (returnDoc.batchId) {
                    targetBatchIdx = batches.findIndex((b) => b.batchId === returnDoc.batchId);
                }
                if (targetBatchIdx === -1 && returnDoc.purchaseInvoiceNo) {
                    const invKey = String(returnDoc.purchaseInvoiceNo).trim().toLowerCase();
                    targetBatchIdx = batches.findIndex((b) => String(b.invoiceNo || '').trim().toLowerCase() === invKey);
                }

                if (targetBatchIdx !== -1) {
                    const tb = batches[targetBatchIdx];
                    tb.remainingQuantity = (Number(tb.remainingQuantity) || 0) + qty;
                    tb.returnedQuantity = Math.max(0, (Number(tb.returnedQuantity) || 0) - qty);
                    if (tb.remainingExtraCost !== undefined || tb.allocatedExtraCost !== undefined) {
                        tb.remainingExtraCost = Math.round(
                            (Number(tb.remainingExtraCost) || 0) + (Number(returnDoc.deductedExtraCost) || 0)
                        );
                    }
                    if (restoreImeis.length > 0) {
                        const existingBatchImeis = Array.isArray(tb.imeis) ? [...tb.imeis] : [];
                        const seenB = new Set(existingBatchImeis.map(getImeiLowerKey).filter(Boolean));
                        for (const im of restoreImeis) {
                            const k = getImeiLowerKey(im);
                            if (k && !seenB.has(k)) {
                                seenB.add(k);
                                existingBatchImeis.push(im);
                            }
                        }
                        tb.imeis = existingBatchImeis;
                    }
                    tb.updatedAt = now;
                    batches[targetBatchIdx] = tb;
                }

                const existingVarImeis = Array.isArray(nextVariant.imeis) ? [...nextVariant.imeis] : [];
                const seenV = new Set(existingVarImeis.map(getImeiLowerKey).filter(Boolean));
                for (const im of restoreImeis) {
                    const k = getImeiLowerKey(im);
                    if (k && !seenV.has(k)) {
                        seenV.add(k);
                        existingVarImeis.push(im);
                    }
                }

                nextVariant = {
                    ...nextVariant,
                    quantity: Math.max(0, (Number(nextVariant.quantity) || 0) + qty),
                    batches,
                    imeis: existingVarImeis,
                    updatedAt: now
                };
            }

            if (wasRestocked) {
                // Move any overflow batch created by this return to the front so it is emptied first
                const batches = Array.isArray(nextVariant.batches) ? [...nextVariant.batches] : [];
                const retNoPrefix = String(returnDoc.returnNo || '').trim().toLowerCase();
                if (retNoPrefix && batches.length > 1) {
                    const overflowIdx = batches.findIndex((b) =>
                        String(b.invoiceNo || '').trim().toLowerCase().startsWith(retNoPrefix)
                    );
                    if (overflowIdx > 0) {
                        const [overflowBatch] = batches.splice(overflowIdx, 1);
                        batches.unshift(overflowBatch);
                        nextVariant = { ...nextVariant, batches };
                    }
                }

                const deductRes = deductReplacementFromVariant(
                    nextVariant,
                    qty,
                    returnDoc.imeis,
                    now
                );
                nextVariant = deductRes.updatedVariant;
            }

            if (wasReplacement) {
                const repUnitCost = Number(returnDoc.replacementCost) > 0
                    ? Math.round(Number(returnDoc.replacementCost) / qty)
                    : (returnDoc.unitCostPrice || returnDoc.unitPurchasePrice);
                nextVariant = restockVariantInventory(
                    nextVariant,
                    {
                        baseCostPrice: repUnitCost,
                        unitCostPrice: repUnitCost,
                        supplierId: returnDoc.supplierId,
                        supplierName: returnDoc.supplierName
                    },
                    qty,
                    returnDoc.replacementImeis,
                    `UNDO-${returnDoc.returnNo}`,
                    returnDoc.invoiceNo,
                    now
                );
            }

            const nextVariants = [...product.variants];
            nextVariants[vIdx] = nextVariant;
            const nextTotalStock = nextVariants.reduce((sum, v) => sum + (Number(v.quantity) || 0), 0);

            await productCollection.updateOne(
                { _id: product._id },
                {
                    $set: {
                        variants: nextVariants,
                        quantity: nextTotalStock,
                        updatedAt: now
                    }
                }
            );
        }

        // Reverse linked purchase tracking when undoing a pre-sale purchase_warranty claim
        if (isPurchaseWarranty && returnDoc.purchaseId && ObjectId.isValid(returnDoc.purchaseId)) {
            const purchase = await purchaseCollection.findOne({ _id: new ObjectId(returnDoc.purchaseId) });
            if (purchase && Array.isArray(purchase.variants)) {
                const returnedKeySet = new Set(
                    (Array.isArray(returnDoc.imeis) ? returnDoc.imeis : [])
                        .map(getImeiLowerKey)
                        .filter(Boolean)
                );
                const tVarId = String(returnDoc.variantId || '').trim();
                const tTitle = String(returnDoc.variantTitle || '').trim().toLowerCase();
                const tBar = String(returnDoc.barcode || '').trim().toLowerCase();

                const nextPurVars = purchase.variants.map((pv) => ({ ...pv }));
                const pvIdx = nextPurVars.findIndex((pv) => {
                    if (tVarId && String(pv.variantId || '').trim() === tVarId) return true;
                    if (tBar && String(pv.barcode || '').trim().toLowerCase() === tBar) return true;
                    if (tTitle && String(pv.title || '').trim().toLowerCase() === tTitle) return true;
                    return nextPurVars.length === 1;
                });

                if (pvIdx !== -1) {
                    const pv = nextPurVars[pvIdx];
                    pv.returnedQuantity = Math.max(0, (Number(pv.returnedQuantity) || 0) - qty);
                    if (Array.isArray(pv.returnedImeis) && returnedKeySet.size > 0) {
                        pv.returnedImeis = pv.returnedImeis.filter((im) => {
                            const k = getImeiLowerKey(im);
                            return !k || !returnedKeySet.has(k);
                        });
                    }
                }

                const totalRetQty = nextPurVars.reduce((s, v) => s + (Number(v.returnedQuantity) || 0), 0);
                const totalOrdQty = Number(purchase.totalQuantity) || nextPurVars.reduce((s, v) => s + (Number(v.quantity) || 0), 0);
                const nextRetStatus = totalRetQty <= 0
                    ? 'none'
                    : (totalOrdQty > 0 && totalRetQty >= totalOrdQty ? 'full' : 'partial');

                await purchaseCollection.updateOne(
                    { _id: purchase._id },
                    {
                        $set: {
                            variants: nextPurVars,
                            returnStatus: nextRetStatus,
                            updatedAt: now
                        }
                    }
                );
            }
        }

        // Reverse linked sale invoice fields & recompute profit
        if (returnDoc.saleId && ObjectId.isValid(returnDoc.saleId)) {
            const sale = await salesCollection.findOne({ _id: new ObjectId(returnDoc.saleId) });
            if (sale) {
                const nextSaleReturns = (Array.isArray(sale.returns) ? sale.returns : []).filter(
                    (sr) => (sr.returnNo || sr.returnId) !== returnDoc.returnNo
                );

                const saleItems = Array.isArray(sale.items) ? sale.items.map((it) => ({ ...it })) : [];
                let targetIdx = Number.isInteger(returnDoc.saleItemIndex) ? returnDoc.saleItemIndex : -1;
                if (targetIdx < 0 || targetIdx >= saleItems.length) {
                    targetIdx = saleItems.findIndex((it) => {
                        const sameProd = returnDoc.productIdStr && String(it?.productId || '') === returnDoc.productIdStr;
                        if (!sameProd) return false;
                        if (returnDoc.variantId && it?.variantId) return String(it.variantId) === String(returnDoc.variantId);
                        if (returnDoc.barcode && it?.barcode) return String(it.barcode).toLowerCase() === String(returnDoc.barcode).toLowerCase();
                        return String(it?.variantTitle || '').toLowerCase() === String(returnDoc.variantTitle || '').toLowerCase();
                    });
                }

                if (targetIdx !== -1 && saleItems[targetIdx]) {
                    const targetItem = saleItems[targetIdx];
                    if (wasReplacement && Array.isArray(targetItem.replacementUnitsMeta) && targetItem.replacementUnitsMeta.length > 0) {
                        const filteredByRetNo = targetItem.replacementUnitsMeta.filter(
                            (m) => m?.returnNo !== returnDoc.returnNo
                        );
                        saleItems[targetIdx] = {
                            ...targetItem,
                            replacementUnitsMeta: filteredByRetNo
                        };
                    }
                }

                // Deterministically recompute every saleItem's state from remaining `nextSaleReturns`
                for (let idx = 0; idx < saleItems.length; idx++) {
                    const summary = deriveSaleItemReturnSummary(saleItems[idx], idx, nextSaleReturns);
                    saleItems[idx] = {
                        ...saleItems[idx],
                        returnedQuantity: summary.netRefundedQty,
                        replacedQuantity: summary.replacedQty,
                        returnedImeis: summary.allReturnedImeis,
                        replacementImeis: summary.allReplacementImeis,
                        returnStatus: summary.itemReturnStatus
                    };
                }

                const creditToReverse = Number(returnDoc.refundCreditAmount ?? returnDoc.refundAmount) || 0;
                const cashToReverse = Number(returnDoc.cashRefunded) || 0;
                const dueToRestore = Number(returnDoc.dueAdjusted) || 0;

                const newRefundAmount = round2(Math.max(0, (Number(sale.refundAmount) || 0) - creditToReverse));
                const newCashRefunded = round2(Math.max(0, (Number(sale.cashRefunded) || 0) - cashToReverse));
                const newDueAmount = round2(Math.max(0, (Number(sale.dueAmount) || 0) + dueToRestore));
                const paidAmount = round2(Math.max(0, Number(sale.paidAmount) || 0));
                const newPaymentStatus = newDueAmount === 0 ? 'paid' : (paidAmount > 0 ? 'partial' : 'due');

                const newReturnStatus = deriveSaleOverallReturnStatus(saleItems, nextSaleReturns);

                const prodIdObjs = [
                    ...new Set(
                        saleItems
                            .map((it) => it?.productId)
                            .filter((pid) => pid && ObjectId.isValid(pid))
                            .map((pid) => String(pid))
                    )
                ].map((pid) => new ObjectId(pid));

                const prods = prodIdObjs.length > 0
                    ? await productCollection.find({ _id: { $in: prodIdObjs } }).toArray()
                    : [];
                const prodMap = new Map(prods.map((p) => [p._id.toString(), p]));

                const draftSale = {
                    ...sale,
                    items: saleItems,
                    refundAmount: newRefundAmount,
                    cashRefunded: newCashRefunded,
                    dueAmount: newDueAmount
                };
                const financials = computeSaleFinancialsAfterReturns(
                    draftSale,
                    nextSaleReturns,
                    prodMap,
                    new Map()
                );

                await salesCollection.updateOne(
                    { _id: sale._id },
                    {
                        $set: {
                            items: saleItems,
                            returns: nextSaleReturns,
                            returnStatus: newReturnStatus,
                            refundAmount: newRefundAmount,
                            cashRefunded: newCashRefunded,
                            dueAmount: newDueAmount,
                            paymentStatus: newPaymentStatus,
                            totalCost: financials.effectiveTotalCost,
                            grossProfit: financials.grossProfit,
                            updatedAt: now
                        }
                    }
                );
            }
        }

        res.send({
            success: true,
            message: `Return ${returnDoc.returnNo} deleted and reversed successfully`,
            deletedReturnNo: returnDoc.returnNo
        });
    } catch (err) {
        console.error('Error deleting return:', err);
        res.status(500).send({
            success: false,
            message: err.message || 'Failed to delete return'
        });
    }
};

module.exports = {
    getSaleReturnContext,
    processSaleReturn,
    getReturns,
    getPendingReturnsByProduct,
    sendToSupplier,
    settleSupplierReturn,
    deleteReturn,
    computeSaleFinancialsAfterReturns,
    resolveOriginBatchAndCost,
    formatDhakaDateStr
};
