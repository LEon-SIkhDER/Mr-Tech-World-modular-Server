const { ObjectId } = require('mongodb');

function normalizeImeiObj(im) {
    if (typeof im === 'string') {
        const imei1 = im.trim();
        return imei1 ? { imei1, imei2: '' } : null;
    }
    if (im && typeof im === 'object') {
        const imei1 = String(im.imei1 || im.imei || '').trim();
        const imei2 = String(im.imei2 || '').trim();
        return imei1 ? { imei1, imei2 } : null;
    }
    return null;
}

function getImeiLowerKey(im) {
    if (typeof im === 'string') return im.trim().toLowerCase();
    if (im && typeof im === 'object') {
        return String(im.imei1 || im.imei || '').trim().toLowerCase();
    }
    return '';
}

function mergeUniqueImeis(existingList, additions) {
    const result = Array.isArray(existingList) ? [...existingList] : [];
    const seen = new Set(result.map(getImeiLowerKey).filter(Boolean));
    for (const im of (Array.isArray(additions) ? additions : [])) {
        const key = getImeiLowerKey(im);
        if (key && !seen.has(key)) {
            seen.add(key);
            result.push(im);
        }
    }
    return result;
}

function findMatchingVariantIndex(variants, itemLike) {
    if (!Array.isArray(variants) || variants.length === 0) return -1;

    const sVarId = String(itemLike?.variantId || '').trim();
    const sBarcode = String(itemLike?.barcode || '').trim().toLowerCase();
    const sTitle = String(itemLike?.variantTitle || itemLike?.title || '').trim().toLowerCase();

    let idx = variants.findIndex((v) => sVarId && String(v.variantId || '').trim() === sVarId);
    if (idx === -1 && sBarcode) {
        idx = variants.findIndex((v) => String(v.barcode || '').trim().toLowerCase() === sBarcode);
    }
    if (idx === -1 && sTitle) {
        idx = variants.findIndex((v) => String(v.title || '').trim().toLowerCase() === sTitle);
    }
    if (idx === -1 && variants.length === 1) {
        idx = 0;
    }
    return idx;
}

function restockVariantInventory(variant, itemLike, returnQty, matchedImeis, refNo, originInvoiceNo, now = new Date()) {
    const cleanImeis = (Array.isArray(matchedImeis) ? matchedImeis : [])
        .map(normalizeImeiObj)
        .filter(Boolean);

    const updatedImeis = cleanImeis.length > 0
        ? mergeUniqueImeis(variant.imeis, cleanImeis)
        : variant.imeis;

    let qtyToRestore = returnQty;
    let imeiCursor = 0;
    const batches = Array.isArray(variant.batches) ? variant.batches.map((b) => ({ ...b })) : [];

    if (batches.length > 0) {
        const targetBasePrice = Number(itemLike?.baseCostPrice ?? itemLike?.unitCostPrice);
        const hasTargetBase = Number.isFinite(targetBasePrice) && targetBasePrice > 0;

        const candidateIndices = [];
        if (hasTargetBase) {
            for (let i = batches.length - 1; i >= 0; i--) {
                const b = batches[i];
                const cap = Math.max(0, (Number(b.receivedQuantity) || 0) - (Number(b.remainingQuantity) || 0));
                if (cap > 0 && Number(b.purchasePrice) === targetBasePrice) {
                    candidateIndices.push(i);
                }
            }
        }
        for (let i = batches.length - 1; i >= 0; i--) {
            if (candidateIndices.includes(i)) continue;
            const b = batches[i];
            const cap = Math.max(0, (Number(b.receivedQuantity) || 0) - (Number(b.remainingQuantity) || 0));
            if (cap > 0) {
                candidateIndices.push(i);
            }
        }

        for (const bIdx of candidateIndices) {
            if (qtyToRestore <= 0) break;
            const batch = batches[bIdx];
            const recQty = Math.max(0, Number(batch.receivedQuantity) || 0);
            const curRem = Math.max(0, Number(batch.remainingQuantity) || 0);
            const capacity = Math.max(0, recQty - curRem);
            const restoreAmt = Math.min(qtyToRestore, capacity);
            if (restoreAmt <= 0) continue;

            const nextRem = curRem + restoreAmt;
            let nextRemExtra = batch.remainingExtraCost;
            if (batch.allocatedExtraCost !== undefined && batch.allocatedExtraCost !== null && recQty > 0) {
                const allocExtra = Math.max(0, Number(batch.allocatedExtraCost) || 0);
                nextRemExtra = nextRem >= recQty
                    ? allocExtra
                    : Math.round((allocExtra * nextRem) / recQty);
            }

            const batchImeisSlice = cleanImeis.slice(imeiCursor, imeiCursor + restoreAmt);
            imeiCursor += batchImeisSlice.length;

            batches[bIdx] = {
                ...batch,
                remainingQuantity: nextRem,
                ...(nextRemExtra !== undefined ? { remainingExtraCost: nextRemExtra } : {}),
                ...(batchImeisSlice.length > 0 || batch.imeis !== undefined
                    ? { imeis: mergeUniqueImeis(batch.imeis, batchImeisSlice) }
                    : {})
            };

            qtyToRestore -= restoreAmt;
        }
    }

    if (qtyToRestore > 0) {
        const overflowImeis = cleanImeis.slice(imeiCursor);
        const unitBase = Math.round(
            Math.max(0, Number(itemLike?.baseCostPrice ?? itemLike?.costPrice ?? itemLike?.unitCostPrice) || 0)
        );
        const unitExtra = Math.round(Math.max(0, Number(itemLike?.extraUnitCost) || 0));
        const overflowExtra = Math.round(unitExtra * qtyToRestore);
        batches.push({
            batchId: new ObjectId().toString(),
            invoiceNo: `${refNo} (${originInvoiceNo || 'RESTOCK'})`,
            supplierId: itemLike?.supplierId || null,
            supplierName: itemLike?.supplierName || 'Customer Return',
            supplierType: 'return',
            purchasePrice: unitBase,
            receivedQuantity: qtyToRestore,
            remainingQuantity: qtyToRestore,
            allocatedExtraCost: overflowExtra,
            remainingExtraCost: overflowExtra,
            imeis: overflowImeis,
            purchaseDate: now.toISOString(),
            createdAt: now
        });
    }

    return {
        ...variant,
        quantity: Math.max(0, (Number(variant.quantity) || 0) + returnQty),
        batches,
        imeis: updatedImeis,
        updatedAt: now
    };
}

module.exports = {
    normalizeImeiObj,
    getImeiLowerKey,
    mergeUniqueImeis,
    findMatchingVariantIndex,
    restockVariantInventory
};
