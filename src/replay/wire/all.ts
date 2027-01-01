import { http } from "./http";
import { http2 } from "./http2";
import { mongodb } from "./mongodb";
import { mysql } from "./mysql";
import { postgres } from "./postgres";
import { redis } from "./redis";
import type { Wire } from "./wire";

export const WIRES: Wire[] = [mysql, postgres, redis, mongodb, http2, http];
