import { Injectable } from "@angular/core";
import { BehaviorSubject } from "rxjs";


@Injectable({ providedIn: 'root' })

export class RefreshService {

  // For Refreshing Cart & Favotites Products
  refresher = new BehaviorSubject<string>("");

  refreshOrders = new BehaviorSubject<boolean>(false);

  constructor() { this.emittNew = 'home' }

  set emittNew(url: string) {
    this.refresher.next(url);
  }

}
