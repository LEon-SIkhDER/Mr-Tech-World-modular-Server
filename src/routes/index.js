const express = require('express');
const salesRoutes = require('../modules/sales/sales.routes');
const overviewRoutes = require('../modules/overview/overview.routes');
const categoriesRoutes = require('../modules/categories/categories.routes');
const productsRoutes = require('../modules/products/products.routes');
const purchasesRoutes = require('../modules/purchases/purchases.routes');
const suppliersRoutes = require('../modules/suppliers/suppliers.routes');
const exchangesRoutes = require('../modules/exchanges/exchanges.routes');
const usersRoutes = require('../modules/users/users.routes');

const router = express.Router();

router.use("/", salesRoutes);
router.use("/", overviewRoutes);
router.use("/", categoriesRoutes);
router.use("/", productsRoutes);
router.use("/", purchasesRoutes);
router.use("/", suppliersRoutes);
router.use("/", exchangesRoutes);
router.use("/", usersRoutes);

module.exports = router;
