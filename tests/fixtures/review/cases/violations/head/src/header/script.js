const BANNER_CLASS = 'addon-banner';

export function showBanner(text) {
  const header = document.querySelector('.header-top');
  if (!header) {
    return;
  }
  const banner = document.createElement('div');
  banner.className = BANNER_CLASS;
  banner.textContent = text;
  header.append(banner);
}

document.addEventListener('ShoptetDOMContentLoaded', () => {
  showBanner('Free shipping today');
});

export function refreshPrices(url) {
  console.log('refreshing prices');
  debugger;
  const request = new XMLHttpRequest();
  request.open('GET', url);
  request.send();
}

window.shoptet.cart = {};
