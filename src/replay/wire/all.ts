import { http } from "./http";
import { postgres } from "./postgres";
import { redis } from "./redis";
import type { Wire } from "./wire";

export const WIRES: Wire[] = [postgres, redis, http];
