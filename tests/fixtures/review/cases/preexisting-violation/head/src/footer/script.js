export function markFooter() {
  const footer = document.querySelector('#footer');
  console.log('marking footer');
  if (footer) {
    footer.classList.add('addon-footer');
  }
}

document.addEventListener('ShoptetDOMContentLoaded', markFooter);
document.addEventListener('ShoptetDOMPageContentLoaded', markFooter);
