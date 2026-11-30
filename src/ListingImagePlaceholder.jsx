import listingNoPhotoImage from './assets/listing-no-photo.png'

export default function ListingImagePlaceholder({ className = '' }) {
  return (
    <img
      className={`listing-image-placeholder${className ? ` ${className}` : ''}`}
      src={listingNoPhotoImage}
      alt="Anúncio sem foto. Imagens ainda não adicionadas."
    />
  )
}
