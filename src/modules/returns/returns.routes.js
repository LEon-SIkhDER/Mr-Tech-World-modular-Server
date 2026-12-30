const express = require('express');
const {
    getSaleReturnContext,
    getReturns,
    getPendingReturnsByProduct,
    sendToSupplier,
    settleSupplierReturn,
    deleteReturn
} = require('./returns.controller');

const router = express.Router();

router.get('/sales/:id/return-context', getSaleReturnContext);
router.get('/returns', getReturns);
router.get('/returns/pending-by-product', getPendingReturnsByProduct);
router.post('/returns/supplier-send', sendToSupplier);
router.post('/returns/:id/supplier-settle', settleSupplierReturn);
router.delete('/returns/:id', deleteReturn);

module.exports = router;
