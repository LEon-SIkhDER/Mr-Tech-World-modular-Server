const express = require('express');
const {
    getSuppliers,
    getSupplierNames,
    createSupplier,
    updateSupplier,
    deleteSupplier
} = require('./suppliers.controller');

const router = express.Router();

router.get("/suppliers", getSuppliers);
router.get("/suppliers/names", getSupplierNames);
router.post("/supplier", createSupplier);
router.put("/supplier/:id", updateSupplier);
router.delete("/supplier/:id", deleteSupplier);

module.exports = router;
