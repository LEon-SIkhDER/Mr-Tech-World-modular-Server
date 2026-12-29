const express = require('express');
const {
    getSupplierPayments,
    getSupplierPaymentById
} = require('./supplierPayments.controller');

const router = express.Router();

router.get('/supplier-payments', getSupplierPayments);
router.get('/supplier-payments/:id', getSupplierPaymentById);

module.exports = router;
