const crypto = require('crypto');
const { getCollections } = require('../config/db');

// Helper to generate a collision-free 5-character cryptographic alphanumeric variant ID (e.g. 7X9KM)
async function generateVariantId(localExistingIds = new Set()) {
    const { productCollection } = getCollections();
    const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    while (true) {
        let code = '';
        for (let i = 0; i < 5; i++) {
            code += chars[crypto.randomInt(0, chars.length)];
        }
        if (localExistingIds.has(code)) continue;

        // Check uniqueness against MongoDB catalog
        const existing = await productCollection.findOne(
            { "variants.variantId": code },
            { projection: { _id: 1 } }
        );
        if (!existing) {
            localExistingIds.add(code);
            return code;
        }
    }
}

// Helper to generate a collision-free 5-character cryptographic alphanumeric Payment ID (e.g. PAY-7X9KM)
async function generatePaymentId(localExistingIds = new Set()) {
    const { purchaseCollection } = getCollections();
    const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    while (true) {
        let code = '';
        for (let i = 0; i < 5; i++) {
            code += chars[crypto.randomInt(0, chars.length)];
        }
        const candidateId = `PAY-${code}`;
        if (localExistingIds.has(candidateId)) continue;

        // Check uniqueness against MongoDB purchase collection
        const existing = await purchaseCollection.findOne(
            { "payments.paymentId": candidateId },
            { projection: { _id: 1 } }
        );
        if (!existing) {
            localExistingIds.add(candidateId);
            return candidateId;
        }
    }
}

// Helper to generate a collision-free 5-character cryptographic alphanumeric Return No (e.g. RET-7K9PX)
async function generateReturnNo(localExistingIds = new Set()) {
    const { purchaseReturnCollection } = getCollections();
    const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    while (true) {
        let code = '';
        for (let i = 0; i < 5; i++) {
            code += chars[crypto.randomInt(0, chars.length)];
        }
        const candidateId = `RET-${code}`;
        if (localExistingIds.has(candidateId)) continue;

        const existing = await purchaseReturnCollection.findOne(
            { returnNo: candidateId },
            { projection: { _id: 1 } }
        );
        if (!existing) {
            localExistingIds.add(candidateId);
            return candidateId;
        }
    }
}

// Helper to generate a collision-free 5-character cryptographic alphanumeric Voucher No (e.g. SPAY-7K9PX)
async function generateVoucherNo(localExistingIds = new Set()) {
    const { supplierPaymentCollection } = getCollections();
    const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    while (true) {
        let code = '';
        for (let i = 0; i < 5; i++) {
            code += chars[crypto.randomInt(0, chars.length)];
        }
        const candidateId = `SPAY-${code}`;
        if (localExistingIds.has(candidateId)) continue;

        const existing = await supplierPaymentCollection.findOne(
            { voucherNo: candidateId },
            { projection: { _id: 1 } }
        );
        if (!existing) {
            localExistingIds.add(candidateId);
            return candidateId;
        }
    }
}

module.exports = {
    generateVariantId,
    generatePaymentId,
    generateReturnNo,
    generateVoucherNo
};
