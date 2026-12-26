const express = require('express');
const {
    getSalesReport,
    getSaleById,
    getAllSales,
    createSale,
    collectSaleDue
} = require('./sales.controller');

const router = express.Router();

router.get("/sales/report", getSalesReport);
router.get("/sales/:id", getSaleById);
router.get("/sales", getAllSales);
router.post("/sale", createSale);
router.patch("/sales/:id/collect-due", collectSaleDue);

module.exports = router;
