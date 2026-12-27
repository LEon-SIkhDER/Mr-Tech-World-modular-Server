const express = require('express');
const {
    getSalesReport,
    getSaleById,
    getAllSales,
    createSale,
    collectSaleDue
} = require('./sales.controller');
const { processSaleReturn } = require('../returns/returns.controller');

const router = express.Router();

router.get("/sales/report", getSalesReport);
router.get("/sales/:id", getSaleById);
router.get("/sales", getAllSales);
router.post("/sale", createSale);
router.patch("/sales/:id/collect-due", collectSaleDue);
router.post("/sales/:id/return", processSaleReturn);

module.exports = router;
