// Service Plugins > payment-provider > phonepe > phonepe-config.js

export function getConfig() {
  return {
    title: 'PhonePe',
    paymentMethods: [
      {
        hostedPage: {
          title: 'PhonePe (UPI, cards, net banking)',
          billingAddressMandatoryFields: ['EMAIL', 'PHONE'],
          // Optional: upload PhonePe's official logo to the site's Media Manager and add
          // logos: { white: { svg: '...', png: '...' }, colored: { svg: '...', png: '...' } }
        },
      },
    ],
    credentialsFields: [
      { simpleField: { name: 'clientId', label: 'PhonePe Client ID' } },
      { simpleField: { name: 'clientSecret', label: 'PhonePe Client Secret' } },
      { simpleField: { name: 'clientVersion', label: 'PhonePe Client Version (usually 1)' } },
      {
        dropdownField: {
          name: 'environment',
          label: 'Environment',
          options: [
            { key: 'sandbox', value: 'Sandbox (test payments)' },
            { key: 'production', value: 'Production (real payments)' },
          ],
        },
      },
    ],
  };
}
