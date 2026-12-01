const { query } = require("express-validator");
const router = require("express").Router();
const controller = require("./notifications.controller");
const v = require("../../utils/validators");
const { validate } = require("../../middlewares/validate.middleware");
const {
  authenticate,
  authorize,
} = require("../../middlewares/auth.middleware");

router.use(authenticate);

// ── Preferencias (config global V1) — solo ADMIN ───────────────
router.get("/preferences", authorize("ADMIN"), controller.getPreferences);

router.patch(
  "/preferences",
  authorize("ADMIN"),
  v.notifications.updatePreferences,
  validate,
  controller.updatePreferences,
);

router.put(
  "/preferences/:type",
  authorize("ADMIN"),
  v.notifications.updatePreference,
  validate,
  controller.updatePreference,
);

// ── Historial / badge — cualquier usuario autenticado ──────────
router.get(
  "/",
  [
    query("page").optional().isInt({ min: 1, max: 100000 })
      .withMessage("page debe ser un entero entre 1 y 100000."),
    query("limit").optional().isInt({ min: 1, max: 100 })
      .withMessage("limit debe ser un entero entre 1 y 100."),
  ],
  validate,
  controller.listByUser,
);

router.get("/unread-count", controller.unreadCount);

router.post("/:id/read", v.notifications.id, validate, controller.markRead);

router.post("/read-all", controller.markAllRead);

router.delete("/", controller.deleteAllByUser);

router.delete("/:id", v.notifications.id, validate, controller.deleteById);

module.exports = router;
