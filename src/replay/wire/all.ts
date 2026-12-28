import { http } from "./http";
import { mongodb } from "./mongodb";
import { mysql } from "./mysql";
import { postgres } from "./postgres";
import { redis } from "./redis";
import type { Wire } from "./wire";

export const WIRES: Wire[] = [mysql, postgres, redis, mongodb, http];
