const express = require('express');
const {
    getExchanges,
    getExchangeById,
    createExchange
} = require('./exchanges.controller');

const router = express.Router();

router.get("/exchanges", getExchanges);
router.get("/exchanges/:id", getExchangeById);
router.post("/exchange", createExchange);

module.exports = router;
