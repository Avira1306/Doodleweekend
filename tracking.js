/* Doodle Weekend tracking: Google Analytics 4 + Meta Pixel.
   1. Paste your IDs below (leave '' to switch that one off).
      GA4 ID looks like G-XXXXXXXXXX (analytics.google.com > Admin > Data streams).
      Meta Pixel ID is a number like 123456789012345 (Meta Events Manager > Data sources).
   2. Add this line just before </head> in index.html and gallery.html:
      <script src="tracking.js" defer></script>
   Nothing loads until an ID is filled in. */
(function () {
  var GA_ID = 'G-V5QV5T22TD';     // e.g. 'G-AB12CD34EF'
  var PIXEL_ID = '1715311876601597';  // e.g. '123456789012345'

  /* ---- Google Analytics 4 ---- */
  if (GA_ID) {
    var s = document.createElement('script');
    s.async = true;
    s.src = 'https://www.googletagmanager.com/gtag/js?id=' + encodeURIComponent(GA_ID);
    document.head.appendChild(s);
    window.dataLayer = window.dataLayer || [];
    window.gtag = function () { window.dataLayer.push(arguments); };
    window.gtag('js', new Date());
    window.gtag('config', GA_ID, { anonymize_ip: true });
  }

  /* ---- Meta Pixel ---- */
  if (PIXEL_ID) {
    !function (f, b, e, v, n, t, s) {
      if (f.fbq) return; n = f.fbq = function () { n.callMethod ? n.callMethod.apply(n, arguments) : n.queue.push(arguments); };
      if (!f._fbq) f._fbq = n; n.push = n; n.loaded = !0; n.version = '2.0'; n.queue = [];
      t = b.createElement(e); t.async = !0; t.src = v; s = b.getElementsByTagName(e)[0]; s.parentNode.insertBefore(t, s);
    }(window, document, 'script', 'https://connect.facebook.net/en_US/fbevents.js');
    window.fbq('init', PIXEL_ID);
    window.fbq('track', 'PageView');
  }

  /* ---- Events ---- */
  function ga(name, params) { if (GA_ID && window.gtag) window.gtag('event', name, params || {}); }
  function fb(name, params, custom) { if (PIXEL_ID && window.fbq) window.fbq(custom ? 'trackCustom' : 'track', name, params || {}); }
  var page = location.pathname.indexOf('gallery') > -1 ? 'gallery' : 'home';

  function ready(fn) { if (document.readyState !== 'loading') fn(); else document.addEventListener('DOMContentLoaded', fn); }
  ready(function () {
    // Registration form sent (the lead that matters)
    var form = document.getElementById('regform');
    if (form) {
      form.addEventListener('submit', function () {
        if (!form.checkValidity()) return;
        var age = (document.getElementById('cage') || {}).value || '';
        var wk = (document.getElementById('wknd') || {}).value || '';
        ga('generate_lead', { currency: 'INR', value: 499, child_age: age, weekend: wk });
        fb('Lead', { currency: 'INR', value: 499, content_name: 'Weekend pack' });
      });
    }

    // Parent sent their UPI payment reference after registering
    document.addEventListener('dw:paid', function () {
      ga('add_payment_info', { currency: 'INR', value: 499, payment_type: 'UPI' });
      fb('AddPaymentInfo', { currency: 'INR', value: 499 });
    });

    document.addEventListener('click', function (e) {
      var a = e.target.closest ? e.target.closest('a,button') : null;
      if (!a) return;
      var href = a.getAttribute('href') || '';
      // "Register" buttons and links
      if (href.indexOf('#register') > -1) {
        ga('click_register', { from_page: page, button_text: (a.textContent || '').trim().slice(0, 40) });
        fb('ClickRegister', { from_page: page }, true);
      }
      // WhatsApp chat button
      else if (href.indexOf('wa.me/') > -1) {
        ga('click_whatsapp', { from_page: page });
        fb('Contact', { method: 'whatsapp' });
      }
      // Direct email links
      else if (href.indexOf('mailto:') === 0) {
        ga('click_email', { from_page: page });
        fb('Contact', { method: 'email' });
      }
      // Free printable
      else if (href.indexOf('.pdf') > -1) {
        ga('download_printable', { file: href });
        fb('DownloadPrintable', { file: href }, true);
      }
      // Gallery: filter chips and photo opens
      else if (a.classList.contains('chip')) {
        ga('gallery_filter', { filter: a.getAttribute('data-filter') || '' });
      }
      else if (a.classList.contains('g-open')) {
        var fig = a.closest('figure');
        var title = fig && fig.querySelector('figcaption b') ? fig.querySelector('figcaption b').textContent : '';
        ga('gallery_photo_open', { photo: title });
      }
      // Links to the gallery from the home page
      else if (href.indexOf('gallery.html') > -1 && page === 'home') {
        ga('open_gallery', {});
        fb('ViewGallery', {}, true);
      }
    }, true);
  });
})();
