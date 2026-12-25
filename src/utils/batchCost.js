/**
 * Total extra + shipping cost pool (integer Taka) to include in COGS/profit for non-exchange purchases.
 */
function calcPurchaseExtraPool(purchaseLike) {
    if (!purchaseLike) return 0;
    if (purchaseLike.isExchange === true || purchaseLike.purchaseType === 'exchange') {
        return 0;
    }
    const shipping = Math.max(0, Number(purchaseLike.shippingCost) || 0);
    const extra = Math.max(0, Number(purchaseLike.extraCost) || 0);
    return Math.round(shipping + extra);
}

/**
 * Equal per-unit integer allocation across purchase variants using running remainder so sum(shares) === totalExtraPool.
 */
function allocateExtraAcrossVariants(variants, totalExtraPool) {
    const list = Array.isArray(variants) ? variants : [];
    let remainingPool = Math.round(Math.max(0, Number(totalExtraPool) || 0));
    let remainingUnits = list.reduce((sum, v) => sum + Math.max(0, Number(v?.quantity) || 0), 0);

    return list.map((v) => {
        const qty = Math.max(0, Number(v?.quantity) || 0);
        if (qty <= 0 || remainingUnits <= 0 || remainingPool <= 0) {
            return 0;
        }
        const share = qty >= remainingUnits
            ? remainingPool
            : Math.round((remainingPool * qty) / remainingUnits);
        remainingPool = Math.max(0, remainingPool - share);
        remainingUnits = Math.max(0, remainingUnits - qty);
        return share;
    });
}

/**
 * Deducts `deductQty` units from `batch` and computes exact integer baseCost, extraCost, totalCost,
 * nextRemainingQuantity, and nextRemainingExtraCost (Option 1).
 */
function deductBatchCost(batch, deductQty) {
    const available = Math.max(0, Number(batch?.remainingQuantity) || 0);
    const deducted = Math.max(0, Math.min(available, Number(deductQty) || 0));
    const remExtra = Math.round(Math.max(0, Number(batch?.remainingExtraCost) || 0));

    if (deducted <= 0 || available <= 0) {
        return {
            deducted: 0,
            baseCost: 0,
            extraCost: 0,
            totalCost: 0,
            nextRemainingQuantity: available,
            nextRemainingExtraCost: remExtra
        };
    }

    const baseCost = Math.round((Number(batch?.purchasePrice) || 0) * deducted);
    const extraCost = deducted >= available
        ? remExtra
        : Math.round((remExtra * deducted) / available);

    return {
        deducted,
        baseCost,
        extraCost,
        totalCost: baseCost + extraCost,
        nextRemainingQuantity: available - deducted,
        nextRemainingExtraCost: Math.max(0, remExtra - extraCost)
    };
}

/**
 * Non-mutating fallback effective unit cost (integer) for legacy/fallback lookups.
 */
function getBatchFallbackUnitCost(batch) {
    if (!batch) return 0;
    const base = Number(batch.purchasePrice) || 0;
    const recQty = Number(batch.receivedQuantity) || 0;
    const remQty = Number(batch.remainingQuantity) || 0;
    let extraPerUnit = 0;
    if (recQty > 0 && batch.allocatedExtraCost !== undefined && batch.allocatedExtraCost !== null) {
        extraPerUnit = (Number(batch.allocatedExtraCost) || 0) / recQty;
    } else if (remQty > 0 && batch.remainingExtraCost !== undefined && batch.remainingExtraCost !== null) {
        extraPerUnit = (Number(batch.remainingExtraCost) || 0) / remQty;
    }
    return Math.round(base + extraPerUnit);
}

/**
 * Reconciles batch allocatedExtraCost & remainingExtraCost when editing a purchase.
 * Preserves exact remainingExtraCost if neither allocation nor quantities changed (e.g. recording supplier payment).
 */
function reconcileBatchExtraOnPurchaseEdit(oldBatch, newAllocatedExtra, newReceivedQty, newRemainingQty) {
    const nextAlloc = Math.round(Math.max(0, Number(newAllocatedExtra) || 0));
    const nextRec = Math.max(0, Number(newReceivedQty) || 0);
    const nextRem = Math.max(0, Number(newRemainingQty) || 0);

    if (nextRem <= 0 || nextRec <= 0 || nextAlloc <= 0) {
        return { allocatedExtraCost: nextAlloc, remainingExtraCost: 0 };
    }

    const oldAlloc = oldBatch?.allocatedExtraCost;
    const oldRec = Number(oldBatch?.receivedQuantity) || 0;
    const oldRem = Number(oldBatch?.remainingQuantity) || 0;
    const hasOldRemExtra = oldBatch?.remainingExtraCost !== undefined && oldBatch?.remainingExtraCost !== null;

    if (hasOldRemExtra && Number(oldAlloc) === nextAlloc && oldRec === nextRec && oldRem === nextRem) {
        return {
            allocatedExtraCost: nextAlloc,
            remainingExtraCost: Math.round(Math.max(0, Number(oldBatch.remainingExtraCost) || 0))
        };
    }

    const nextRemExtra = nextRem >= nextRec
        ? nextAlloc
        : Math.round((nextAlloc * nextRem) / nextRec);

    return {
        allocatedExtraCost: nextAlloc,
        remainingExtraCost: Math.max(0, nextRemExtra)
    };
}

module.exports = {
    calcPurchaseExtraPool,
    allocateExtraAcrossVariants,
    deductBatchCost,
    getBatchFallbackUnitCost,
    reconcileBatchExtraOnPurchaseEdit
};
