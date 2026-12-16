// Seeds demo accounts into the demo database. Runs with cwd = the app copy.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import {
  ADMIN_OBJECT_ID,
  APP_DIR,
  DEMO_PASSWORD,
  MONGO_URI,
  REPO_DIR,
  STATE_FILE,
  readDashboardSettings,
} from "./config.mjs";

const require = createRequire(path.join(REPO_DIR, "package.json"));
const mongoose = require("mongoose");
const bcrypt = require("bcrypt");
const model = async (name) =>
  (await import(pathToFileURL(path.join(APP_DIR, `Models/${name}.js`)).href)).default;

const [Role, User, Coach, Athlete, Exercise] = await Promise.all(
  ["Role", "User", "Coach", "Athlete", "Exercise"].map(model)
);

await mongoose.connect(MONGO_URI);

const roles = {};
for (const name of ["admin", "coach", "athlete"]) {
  await Role.updateOne({ name }, { $set: { name } }, { upsert: true });
  roles[name] = await Role.findOne({ name }).lean();
}

const password = await bcrypt.hash(DEMO_PASSWORD, 10);
let phone = 0;
const createUser = async (fields, role, { admin = false } = {}) => {
  phone += 1;
  const user = new User({
    password,
    authProvider: "local",
    gender: "male",
    status: "active",
    phoneNumber: `0100000000${phone}`,
    // Unique placeholders: the schema defaults these to null under a unique index.
    googleId: `demo-google-${phone}`,
    appleId: `demo-apple-${phone}`,
    role_id: roles[role]._id,
    ...fields,
  });
  user.$locals.allowAdminCreate = admin;
  await user.save();
  return user;
};

const { adminEmail } = readDashboardSettings();
const admin = await createUser(
  { _id: ADMIN_OBJECT_ID, email: adminEmail, firstName: "Demo", lastName: "Admin" },
  "admin",
  { admin: true }
);

const coach = await createUser({ email: "coach@demo.local", firstName: "Karim", lastName: "Coach" }, "coach");
await Coach.create({
  userId: coach._id,
  type: "gym",
  sport: "Gym",
  trainingExperience: "Demo",
  yearOfExperience: 5,
  motivation: "Demo",
  headline: "Demo coach",
  monthlyPriceEgp: 1000,
  weeklySubscriptionEnabled: true,
  // Packages: each must be below monthly price × months.
  quarterlyPriceEgp: 2700,
  semiannualPriceEgp: 5100,
  annualPriceEgp: 9600,
  AcceptTermsAndConditions: true,
  walletNumber: "01000000000",
});

// A second live coach who never cancelled; dearer on purpose (search order test).
const coach2 = await createUser({ email: "coach2@demo.local", firstName: "Laila", lastName: "Coach" }, "coach");
await Coach.create({
  userId: coach2._id,
  type: "gym",
  sport: "Gym",
  trainingExperience: "Demo",
  yearOfExperience: 3,
  motivation: "Demo",
  headline: "Demo coach 2",
  monthlyPriceEgp: 2000,
  AcceptTermsAndConditions: true,
  walletNumber: "01000000001",
  liveSessionsEnabled: true,
  liveHourlyPriceEgp: 500,
  liveNotesAcceptedAt: new Date(),
});

const athletes = {};
const names = { A: "Ahmed", B: "Bassem", C: "Chady", D: "Dina", E: "Eslam" };
for (const [key, firstName] of Object.entries(names)) {
  const user = await createUser(
    { email: `athlete.${key.toLowerCase()}@demo.local`, firstName, lastName: `Athlete-${key}` },
    "athlete"
  );
  await Athlete.create({
    userId: user._id,
    weight: 75,
    height: 175,
    trainingFrequency: "3",
    dateOfBirth: new Date("1995-01-01"),
  });
  athletes[key] = { id: user._id.toString(), email: user.email, name: firstName };
}

const exercise = await Exercise.create({
  userId: coach._id,
  nameAr: "سكوات",
  nameEn: "Squat",
  type: "gym",
  targetBodyParts: ["legs"],
  image: "images/demo.png",
});

fs.writeFileSync(
  STATE_FILE,
  JSON.stringify(
    {
      admin: { id: admin._id.toString(), email: admin.email },
      coach: { id: coach._id.toString(), email: coach.email },
      coach2: { id: coach2._id.toString(), email: coach2.email },
      athletes,
      exerciseId: exercise._id.toString(),
      tokens: {},
      subscriptions: {},
      workoutId: null,
    },
    null,
    2
  )
);

await mongoose.disconnect();
