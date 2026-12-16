const express = require('express');
const {
    getSalesReport,
    getSaleById,
    getAllSales,
    createSale
} = require('./sales.controller');

const router = express.Router();

router.get("/sales/report", getSalesReport);
router.get("/sales/:id", getSaleById);
router.get("/sales", getAllSales);
router.post("/sale", createSale);

module.exports = router;
