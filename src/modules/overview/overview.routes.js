const express = require('express');
const { getOverview } = require('./overview.controller');

const router = express.Router();

router.get("/overview", getOverview);

module.exports = router;
