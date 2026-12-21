import { Router } from "express";
import { authorization } from "../middlewares/authorization.js";
import { methods as user } from "../controllers/user.js";
import { enterpriseMembers } from "../controllers/enterprise_members.js";
import { discovery } from "../controllers/discovery.js";
import { validateRequest } from "../middlewares/validateRequest.js";
import { updateInterestsSchema } from "../schemas/discovery.js";
import { publicRead } from "../middlewares/publicAccess.js";
import { publicUsersBatchSchema } from "../schemas/user.js";

const router = Router();

// Rutas estáticas antes de rutas parametrizadas (:id)
router.get("/", authorization.onlyAdmin, user.getAllUsers);
// Requiere sesión: lista usuarios por ciudad y consume cuota de Google Maps.
router.get(
  "/unique-by-location",
  authorization.isLoged,
  user.getUniqueUsersByLocation,
);
router.get("/info", authorization.isLoged, user.getMyUserInfo);
router.post(
  "/public/batch",
  validateRequest(publicUsersBatchSchema),
  user.getPublicUsersBatch,
);
router.patch("/", authorization.isLoged, user.updateMyUserPatch);

router.get("/:id", authorization.isLoged, user.getUserById);
router.get("/:id/info", authorization.tryAuthenticate, user.getUserInfo);
router.get("/:id/public", user.getPublicUserInfo);
router.get("/:id/profile", publicRead, user.getPublicUserProfile);
router.patch("/:id", authorization.isLoged, user.updateUserPatch);
router.delete("/:id", authorization.isLoged, user.removeUser);

// Rutas bajo /api/user (singular)
export const userSingularRouter = Router();
userSingularRouter.get(
  "/my-organizations",
  authorization.isLoged,
  enterpriseMembers.getMyCorporateMemberships,
);
userSingularRouter.get(
  "/me/interests",
  authorization.isLoged,
  discovery.getMyInterests,
);
userSingularRouter.put(
  "/me/interests",
  authorization.isLoged,
  validateRequest(updateInterestsSchema),
  discovery.updateMyInterests,
);

export default router;
