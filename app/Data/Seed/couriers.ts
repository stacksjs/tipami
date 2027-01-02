import { db } from '@stacksjs/database'
import type { CourierVehicleType } from '../../Actions/Courier/vehicle-type'
import { GERMAN_COURIER } from './accounts'

/** `model` is what a buyer at a window would look for; `vehicle` is the number on it. */
export type DemoCourier = { name: string, vehicle: string, model: string, vehicleType: CourierVehicleType, lat: number, lng: number }

export const GERMAN_VEHICLE = {
  name: GERMAN_COURIER.name, vehicle: 'Bike 4201', model: 'Riese & Müller Load', vehicleType: 'bicycle', lat: 51.2562, lng: 7.1508, market: 'nordrhein-westfalen',
} as const
export const DUTCH_VEHICLE = {
  name: 'Bram Vermeer', vehicle: 'Fiets 1012', model: 'Urban Arrow Cargo', vehicleType: 'bicycle', lat: 52.3676, lng: 4.9041, market: 'amsterdam',
} as const
export const LA_COURIERS: DemoCourier[] = [
  { name: 'Rosa Delgado', vehicle: 'Vespa 2141', model: 'Vespa Primavera', vehicleType: 'motor_vehicle', lat: 34.0195, lng: -118.4912 },
  { name: 'Tomas Neal', vehicle: 'Bike 0071', model: 'Tern GSD', vehicleType: 'bicycle', lat: 34.0089, lng: -118.4973 },
  { name: 'Priya Raman', vehicle: 'Vespa 3382', model: 'Vespa Sprint', vehicleType: 'motor_vehicle', lat: 33.9903, lng: -118.4664 },
  { name: 'Bea Whitfield', vehicle: 'Bike 0114', model: 'Surly Big Dummy', vehicleType: 'bicycle', lat: 34.0270, lng: -118.4880 },
  { name: 'Ade Okonjo', vehicle: 'Car 8820', model: 'Toyota bZ', vehicleType: 'motor_vehicle', lat: 34.0161, lng: -118.4956 },
  { name: 'Sam Ruiz', vehicle: 'Bike 0203', model: 'Specialized Globe Haul', vehicleType: 'bicycle', lat: 33.9928, lng: -118.4741 },
  { name: 'Nia Fletcher', vehicle: 'Vespa 5566', model: 'Vespa GTS', vehicleType: 'motor_vehicle', lat: 34.0316, lng: -118.4977 },
  { name: 'Ivan Petrov', vehicle: 'Car 4417', model: 'Honda Fit', vehicleType: 'motor_vehicle', lat: 34.0104, lng: -118.4917 },
]
export const DEMO_COURIERS = [...LA_COURIERS.map(courier => ({ ...courier, market: 'los-angeles' })), GERMAN_VEHICLE, DUTCH_VEHICLE]
export const DEMO_COURIER_PHONE = '+15550000000'
export const DEMO_COURIER_LICENSE = 'DEMO'

export async function seedCouriers(marketIds: Record<string, number>): Promise<number> {
  let count = 0
  for (const courier of DEMO_COURIERS) {
    const marketId = marketIds[courier.market]
    if (marketId && await seedCourier(courier, marketId))
      count++
  }

  return count
}

export async function seedCourier(courier: DemoCourier, marketId: number): Promise<boolean> {
  const existing = await db.selectFrom('couriers').where('name', '=', courier.name).select('id').executeTakeFirst()
  if (existing)
    return false

  const saved = await db.insertInto('couriers').values({
    uuid: crypto.randomUUID(),
    name: courier.name,
    phone: DEMO_COURIER_PHONE,
    vehicle_number: courier.vehicle,
    vehicle_type: courier.vehicleType,
    license: DEMO_COURIER_LICENSE,
    status: 'active',
    latitude: courier.lat,
    longitude: courier.lng,
    heading: 0,
    speed: 0,
  }).returning('id').executeTakeFirstOrThrow()

  // Written on its own: the insert's row type is generated from the framework's
  // courier, which has no such column, and casting the whole row to get one
  // field past it would stop the other eleven being checked.
  await db.updateTable('couriers').set({ vehicle_model: courier.model } as never).where('id', '=', Number(saved.id)).execute()
  await db.insertInto('courier_markets').values({ courier_id: Number(saved.id), market_id: marketId }).execute()
  return true
}
