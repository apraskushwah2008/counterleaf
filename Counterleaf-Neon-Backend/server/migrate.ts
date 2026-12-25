import { db } from "./db.ts";
console.log("Schema ready", db.prepare("PRAGMA user_version").get());
db.close();
