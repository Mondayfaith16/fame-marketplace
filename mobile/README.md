# FAME mobile app

Cross-platform Android and iOS app built with Expo and React Native.

## Current foundation

- FAME purple, gold and black visual identity.
- Native home screen and service-category cards.
- Connection check against the existing FAME Worker health endpoint.
- Existing FAME website link.
- Android and iOS app identifiers reserved as `com.fame.marketplace`.

## Run locally

Install Node.js 22.13 or newer, then:

```bash
cd mobile
npm install
npx expo start
```

Use an Expo development build compatible with SDK 58 to run the app on a physical device. An iOS production build and App Store submission require access to Apple's developer services; Android production builds require Google Play Console access.

## Existing platform

The app points to the existing FAME Worker:

`https://fame-marketplace.cashmonarch.workers.dev`

The health check is connected. Native sign-in, secure token/session handling, customer and vendor dashboards, and payment flows are not enabled yet. They must be integrated with the existing Worker API before the app is used for real customer transactions. Do not put payment-provider secret keys in this app.
