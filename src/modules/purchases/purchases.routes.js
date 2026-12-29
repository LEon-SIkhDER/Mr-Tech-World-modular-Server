const express = require('express');
const {
    getPurchases,
    getPurchaseById,
    deletePurchase,
    createPurchase,
    updatePurchase,
    payPurchaseDue
} = require('./purchases.controller');
const {
    getReturnablePurchases,
    createPurchaseReturn,
    getPurchaseReturns,
    getPurchaseReturnById
} = require('./purchaseReturns.controller');

const router = express.Router();

router.get("/purchases", getPurchases);
router.get("/purchases/returnable", getReturnablePurchases);
router.get("/purchases/:id", getPurchaseById);
router.delete("/purchase/:id", deletePurchase);
router.post("/purchase", createPurchase);
router.patch("/purchases/:id", updatePurchase);
router.patch("/purchases/:id/pay-due", payPurchaseDue);

router.get("/purchase-returns", getPurchaseReturns);
router.get("/purchase-returns/:id", getPurchaseReturnById);
router.post("/purchase-returns", createPurchaseReturn);

module.exports = router;
