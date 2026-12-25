import type { PharmacyInfo, StockItem } from '../types';

export const DEMO_PHARMACY: PharmacyInfo = {
  pharmacy_name: 'Jeevan Jyoti Hospital Pharmacy',
  pharmacy_type: 'Hospital',
  license_number: 'UP-LKO-2024-11982',
  licensee_name: 'Dr. R. K. Verma',
  premises_address: 'Sector-C, Aliganj, Lucknow, Uttar Pradesh 226024',
  pharmacist_name: 'Amit Kumar Sharma',
  pharmacist_reg_no: 'UPPC-45892',
  pharmacist_photo_url: '',
  last_updated: new Date().toISOString(),
};

export const DEMO_STOCK: StockItem[] = [
  {
    manufacturer_name: 'Sun Pharma',
    brand_name: 'Pantocid 40',
    generic_name: 'Pantoprazole 40 mg',
    ptr: 98.5,
    ptc: 155.0,
    stock_status: 'In Stock (120 strips)',
  },
  {
    manufacturer_name: 'Cipla Ltd',
    brand_name: 'Augmentin 625 Duo',
    generic_name: 'Amoxycillin 500 mg + Clavulanic Acid 125 mg',
    ptr: 168.0,
    ptc: 223.5,
    stock_status: 'In Stock (48 strips)',
  },
  {
    manufacturer_name: 'Micro Labs',
    brand_name: 'Dolo 650',
    generic_name: 'Paracetamol 650 mg',
    ptr: 22.4,
    ptc: 33.8,
    stock_status: 'In Stock (210 strips)',
  },
  {
    manufacturer_name: 'GSK India',
    brand_name: 'Calpol 500',
    generic_name: 'Paracetamol 500 mg',
    ptr: 11.2,
    ptc: 16.5,
    stock_status: 'Out of Stock',
  },
  {
    manufacturer_name: 'Abbott India',
    brand_name: 'Thyronorm 50',
    generic_name: 'Thyroxine Sodium 50 mcg',
    ptr: 142.0,
    ptc: 205.0,
    stock_status: 'In Stock (36 bottles)',
  },
  {
    manufacturer_name: 'Alkem Laboratories',
    brand_name: 'Taxim-O 200',
    generic_name: 'Cefixime 200 mg',
    ptr: 78.9,
    ptc: 112.0,
    stock_status: 'In Stock (65 strips)',
  },
];

export const SAMPLE_CSV = `Company,Item Name,Salt Composition,P.Rate,MRP,Closing Qty
Dr. Reddy's,Omez 20,Omeprazole 20 mg,42.50,62.00,In Stock (90 strips)
Torrent Pharma,Shelcal 500,Calcium 500 mg + Vitamin D3,94.00,138.00,In Stock (55 strips)
Mankind Pharma,Montair-LC,Montelukast + Levocetirizine,120.00,185.00,Out of Stock
Zydus Cadila,Atorva 10,Atorvastatin 10 mg,58.25,84.00,In Stock (74 strips)`;
