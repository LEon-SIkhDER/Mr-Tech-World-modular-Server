const express = require('express');
const {
    getRetailerNames,
    ensureRetailer,
    createRetailer,
    getRetailers,
    getRetailerDetails,
    updateRetailer,
    deleteRetailer,
    collectRetailerDue
} = require('./retailers.controller');

const router = express.Router();

router.get("/retailers", getRetailers);
router.get("/retailers/names", getRetailerNames);
router.post("/retailers/ensure", ensureRetailer);
router.post("/retailer", createRetailer);
router.get("/retailer/:id/details", getRetailerDetails);
router.get("/retailers/:id", getRetailerDetails);
router.put("/retailer/:id", updateRetailer);
router.delete("/retailer/:id", deleteRetailer);
router.post("/retailer/:id/collect-due", collectRetailerDue);
router.post("/retailers/:id/collect-due", collectRetailerDue);

module.exports = router;
