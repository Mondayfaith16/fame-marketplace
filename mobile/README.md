# FAME mobile app

Cross-platform Android and iOS app built with Expo SDK 58 and React Native 0.88.

## Current foundation

- FAME purple, gold and black visual identity.
- Light, dark, and automatic appearance options; the selection is saved on the device and automatic follows the phone's system appearance.
- Native sign-in screen using the existing FAME email and password.
- Mobile session token stored with Expo SecureStore (Android Keystore / iOS Keychain).
- Bearer-token authentication shares the existing FAME user sessions and database.
- Session restore, sign-out, and an authenticated session check.
- Existing FAME website link and backend health check.
- Android and iOS app identifiers: `com.fame.marketplace`.

## Run locally

Use Node.js 22.13 or newer:

```bash
cd mobile
npm install
npx expo install --fix
npx expo start
```

Use an SDK 58-compatible development build on a physical device. Production Android and iOS builds and store submissions are separate release steps.

## Existing platform

The app uses the existing FAME Worker:

`https://fame-marketplace.cashmonarch.workers.dev`

The mobile authentication changes in the current branch add bearer-token support to the existing session system. The same user accounts and session table are used; mobile credentials are stored securely on the device. Live wallet, order, pricing, vendor and payment screens still need to be connected and tested before release.

Never put Flutterwave, VTUAgent, or other provider secret keys in the mobile app.
