export default {
  serverExternalPackages: ["mongodb"],
  poweredByHeader: false,
  distDir: process.env.PARKING_ISOLATED_BUILD === "1" ? ".next-validation" : ".next",
};
