export default {
   description: "Media controls and synced lyrics above your account, for any player on Linux",
   version: "0.2.0",
   author: "daotheone",
   // nowplayingd, which the plugin needs, only exists for Linux so far.
   platform: "linux",
   permissions: ["http"],
   // Panel images and the account-row button.
   minSunbird: "2026.12.03.0301",
} satisfies Phoenix.Manifest;
