const express = require('express');
const {
    getCategories,
    getCategoryNames,
    getCategoryDetails,
    createCategory,
    updateCategory,
    deleteCategory
} = require('./categories.controller');

const router = express.Router();

router.get("/categories", getCategories);
router.get("/categories/names", getCategoryNames);
router.get("/category/:id/details", getCategoryDetails);
router.get("/categories/:id", getCategoryDetails);
router.post("/category", createCategory);
router.put("/category/:id", updateCategory);
router.delete("/category/:id", deleteCategory);

module.exports = router;
