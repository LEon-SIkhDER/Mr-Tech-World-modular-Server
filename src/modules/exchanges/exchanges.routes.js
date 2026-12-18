const express = require('express');
const {
    getExchanges,
    getExchangeById,
    createExchange,
    updateExchange,
    fullUpdateExchange,
    deleteExchange
} = require('./exchanges.controller');

const router = express.Router();

router.get("/exchanges", getExchanges);
router.get("/exchanges/:id", getExchangeById);
router.post("/exchange", createExchange);
router.patch("/exchanges/:id", updateExchange);
router.put("/exchanges/:id/full", fullUpdateExchange);
router.delete("/exchange/:id", deleteExchange);
router.delete("/exchanges/:id", deleteExchange);

module.exports = router;
