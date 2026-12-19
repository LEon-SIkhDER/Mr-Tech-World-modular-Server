const express = require('express');
const {
    getPurchases,
    getPurchaseById,
    deletePurchase,
    createPurchase,
    updatePurchase
} = require('./purchases.controller');

const router = express.Router();

router.get("/purchases", getPurchases);
router.get("/purchases/:id", getPurchaseById);
router.delete("/purchase/:id", deletePurchase);
router.post("/purchase", createPurchase);
router.patch("/purchases/:id", updatePurchase);

module.exports = router;
