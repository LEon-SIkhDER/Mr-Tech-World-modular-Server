const express = require('express');
const { getUsers, generateToken, compareToken, getTokens, deleteToken, updateUserRole, updateUserBlockStatus } = require('./users.controller');

const router = express.Router();

router.get("/users", getUsers);
router.patch("/users/:id/role", updateUserRole);
router.patch("/users/:id/block", updateUserBlockStatus);
router.get("/token/generate", generateToken);
router.get("/token/compare/:token", compareToken);
router.get("/token/get", getTokens);
router.delete("/token/delete/:id", deleteToken);

module.exports = router;
