export function markFooter() {
  const footer = document.querySelector('#footer');
  if (footer) {
    footer.classList.add('addon-footer');
  }
}

document.addEventListener('ShoptetDOMContentLoaded', markFooter);
