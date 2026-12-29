const express = require('express');
const {
    getSuppliers,
    getSupplierNames,
    getSupplierDetails,
    createSupplier,
    updateSupplier,
    deleteSupplier,
    paySupplierDue
} = require('./suppliers.controller');

const router = express.Router();

router.get("/suppliers", getSuppliers);
router.get("/suppliers/names", getSupplierNames);
router.get("/supplier/:id/details", getSupplierDetails);
router.get("/suppliers/:id", getSupplierDetails);
router.post("/supplier", createSupplier);
router.put("/supplier/:id", updateSupplier);
router.delete("/supplier/:id", deleteSupplier);
router.post("/supplier/:id/pay-due", paySupplierDue);
router.post("/suppliers/:id/pay-due", paySupplierDue);

module.exports = router;
