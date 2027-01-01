function ensureIndexes({
    categoryCollection,
    productCollection,
    purchaseCollection,
    purchaseReturnCollection,
    returnCollection,
    damagedItemCollection,
    supplierCollection,
    supplierPaymentCollection,
    retailerCollection,
    salesCollection,
    signupTokenCollection
}) {
    // Ensure unique index on invoiceNo to guarantee mathematical non-duplication
    salesCollection.createIndex({ invoiceNo: 1 }, { unique: true }).catch(err => console.error("Error creating sales invoice index:", err));

    salesCollection.createIndex({ createdAt: -1 }).catch(() => { });
    salesCollection.createIndex({ saleDate: -1 }).catch(() => { });
    salesCollection.createIndex({ paymentStatus: 1 }).catch(() => { });
    salesCollection.createIndex({ paymentMethod: 1 }).catch(() => { });
    salesCollection.createIndex({ totalPayable: 1 }).catch(() => { });
    salesCollection.createIndex({ priceType: 1 }).catch(() => { });
    salesCollection.createIndex({ priceType: 1, "customer.name": 1, saleDate: -1 }).catch(() => { });

    if (retailerCollection) {
        retailerCollection.createIndex({ nameLower: 1 }, { unique: true }).catch(err => console.error("Error creating retailers nameLower index:", err));
        retailerCollection.createIndex({ name: 1 }).catch(() => { });
        retailerCollection.createIndex({ createdAt: -1 }).catch(() => { });
    }

    // Category & Product indexes for fast relational lookup and sort
    productCollection.createIndex({ status: 1 }).catch(() => { });
    productCollection.createIndex({ status: 1, category: 1 }).catch(() => { });
    productCollection.createIndex({ category: 1 }).catch(() => { });
    productCollection.createIndex({ createdAt: -1 }).catch(() => { });
    productCollection.createIndex({ name: 1 }).catch(() => { });
    productCollection.createIndex({ brand: 1 }).catch(() => { });
    productCollection.createIndex({ "variants.barcode": 1 }).catch(() => { });
    // Ensure unique index on variantId to guarantee mathematical non-duplication across catalog
    productCollection.createIndex({ "variants.variantId": 1 }, { unique: true, sparse: true }).catch(err => {
        if (err && err.codeName === 'IndexOptionsConflict') {
            productCollection.dropIndex("variants.variantId_1").then(() => {
                productCollection.createIndex({ "variants.variantId": 1 }, { unique: true, sparse: true });
            }).catch(() => { });
        }
    });
    categoryCollection.createIndex({ createdAt: -1 }).catch(() => { });

    // Supplier & Purchase indexes for fast relational lookup, purchase linking, and sort
    supplierCollection.createIndex({ nameLower: 1 }, { unique: true, sparse: true }).catch(err => console.error("Error creating suppliers nameLower index:", err));
    supplierCollection.createIndex({ createdAt: -1 }).catch(() => { });
    supplierCollection.createIndex({ name: 1 }).catch(() => { });
    if (supplierPaymentCollection) {
        supplierPaymentCollection.createIndex({ voucherNo: 1 }, { unique: true }).catch(err => console.error("Error creating supplierPayments voucherNo index:", err));
        supplierPaymentCollection.createIndex({ supplierId: 1, paymentDate: -1 }).catch(() => { });
        supplierPaymentCollection.createIndex({ supplierName: 1, paymentDate: -1 }).catch(() => { });
        supplierPaymentCollection.createIndex({ paymentDate: -1 }).catch(() => { });
        supplierPaymentCollection.createIndex({ createdAt: -1 }).catch(() => { });
        supplierPaymentCollection.createIndex({ paymentMethod: 1 }).catch(() => { });
        supplierPaymentCollection.createIndex({ type: 1 }).catch(() => { });
        supplierPaymentCollection.createIndex({ "allocations.purchaseId": 1 }).catch(() => { });
    }
    purchaseCollection.createIndex({ supplierId: 1 }).catch(() => { });
    purchaseCollection.createIndex({ createdAt: -1 }).catch(() => { });
    purchaseCollection.createIndex({ purchaseDate: -1 }).catch(() => { });
    purchaseCollection.createIndex({ invoiceNo: 1 }).catch(() => { });
    purchaseCollection.createIndex({ supplierName: 1 }).catch(() => { });
    purchaseCollection.createIndex({ productName: 1 }).catch(() => { });
    purchaseCollection.createIndex({ productId: 1 }).catch(() => { });
    purchaseCollection.createIndex({ totalCost: -1 }).catch(() => { });
    purchaseCollection.createIndex({ totalQuantity: -1 }).catch(() => { });
    purchaseCollection.createIndex({ "payments.paymentId": 1 }).catch(() => { });
    purchaseCollection.createIndex({ isExchange: 1, createdAt: -1 }).catch(() => { });
    purchaseCollection.createIndex({ purchaseType: 1, createdAt: -1 }).catch(() => { });
    purchaseCollection.createIndex({ exchangeNo: 1 }).catch(() => { });
    purchaseCollection.createIndex({ returnStatus: 1 }).catch(() => { });
    if (purchaseReturnCollection) {
        purchaseReturnCollection.createIndex({ returnNo: 1 }, { unique: true }).catch(err => console.error("Error creating purchaseReturn returnNo index:", err));
        purchaseReturnCollection.createIndex({ supplierId: 1, createdAt: -1 }).catch(() => { });
        purchaseReturnCollection.createIndex({ "items.purchaseId": 1 }).catch(() => { });
        purchaseReturnCollection.createIndex({ createdAt: -1 }).catch(() => { });
        purchaseReturnCollection.createIndex({ returnDate: -1 }).catch(() => { });
    }
    salesCollection.createIndex({ exchangeId: 1 }).catch(() => { });
    salesCollection.createIndex({ exchangeNo: 1 }).catch(() => { });
    productCollection.createIndex({ "variants.batches.supplierId": 1 }).catch(() => { });
    productCollection.createIndex({ "variants.batches.supplierName": 1 }).catch(() => { });
    productCollection.createIndex({ "variants.batches.supplier": 1 }).catch(() => { });
    productCollection.createIndex({ supplierName: 1 }).catch(() => { });
    productCollection.createIndex({ supplier: 1 }).catch(() => { });
    if (signupTokenCollection) {
        signupTokenCollection.createIndex({ token: 1 }, { unique: true }).catch(err => console.error("Error creating signupToken index:", err));
        signupTokenCollection.createIndex({ expiresAt: 1 }).catch(() => { });
        signupTokenCollection.createIndex({ createdAt: -1 }).catch(() => { });
        signupTokenCollection.createIndex({ createdAt: 1 }, { expireAfterSeconds: 86400 }).catch(err => {
            if (err && err.codeName === 'IndexOptionsConflict') {
                signupTokenCollection.dropIndex("createdAt_1").then(() => {
                    signupTokenCollection.createIndex({ createdAt: 1 }, { expireAfterSeconds: 86400 });
                }).catch(() => { });
            } else {
                console.error("Error creating signupToken TTL index:", err);
            }
        });
        signupTokenCollection.createIndex({ status: 1 }).catch(() => { });
    }
    if (damagedItemCollection) {
        damagedItemCollection.createIndex({ damagedNo: 1 }, { unique: true }).catch(err => console.error("Error creating damagedItems index:", err));
        damagedItemCollection.createIndex({ productId: 1, status: 1, createdAt: -1 }).catch(() => { });
        damagedItemCollection.createIndex({ productIdStr: 1, status: 1 }).catch(() => { });
        damagedItemCollection.createIndex({ saleId: 1 }).catch(() => { });
        damagedItemCollection.createIndex({ returnNo: 1 }).catch(() => { });
        damagedItemCollection.createIndex({ status: 1, createdAt: -1 }).catch(() => { });
    }
    if (returnCollection) {
        returnCollection.createIndex({ returnNo: 1 }, { unique: true }).catch(err => console.error("Error creating returns returnNo index:", err));
        returnCollection.createIndex({ status: 1, createdAt: -1 }).catch(() => { });
        returnCollection.createIndex({ productIdStr: 1, status: 1 }).catch(() => { });
        returnCollection.createIndex({ supplierIdStr: 1, status: 1 }).catch(() => { });
        returnCollection.createIndex({ saleIdStr: 1 }).catch(() => { });
        returnCollection.createIndex({ returnDate: -1 }).catch(() => { });
        returnCollection.createIndex({ returnDateStr: 1 }).catch(() => { });
        returnCollection.createIndex({ "imeis.imei1": 1 }).catch(() => { });
        returnCollection.createIndex({ barcode: 1 }).catch(() => { });
    }
}

module.exports = ensureIndexes;
